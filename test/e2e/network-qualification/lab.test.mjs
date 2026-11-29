import test from 'node:test';
import assert from 'node:assert/strict';
import { createFaults } from './faults.mjs';
import { activityTimeline, assertDirectWork, assertIdle, counterDelta, waitForHostQuiet, assertNoPendingNetworkWork, requestsInSegment } from './evidence.mjs';
import { runNetworkScenario } from './scenarios.mjs';
import { observeIdleDuration, progressWriter } from './idle-progress.mjs';
import { releaseAnchor, selectedProductVersion, sha256 } from './anchor.mjs';
import { currentOperationApplied, assertHiddenDirectPath } from './first-app.mjs';
import { authenticatedTransportSnapshot, authenticatedRouteMatches, awaitAuthenticatedRoute } from '../../../scripts/first-app-peer.mjs';
import { prepareMountTargets } from './mounts.mjs';
import { createBrowserNetworkControls } from './browser-controls.mjs';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const baseline = () => ({ instance: 'private-epoch', hostRequests: 10, relayBytes: 100,
  sentReliableBytes: 20, receivedReliableBytes: 20, sentLiveBytes: 30, receivedLiveBytes: 30 });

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
  timeline.record('blocked', 'relay', { relayBytes: 123, url: 'secret-url', peerId: 'secret-id', payload: 'secret' });
  timeline.record('restored', 'direct', { sentReliableBytes: 77 });
  const value = timeline.snapshot();
  assert.equal(value.dropped, 1);
  assert.equal(value.items.length, 2);
  assert.deepEqual(value.items[0], { at: '2026-11-21T01:02:03.004Z', phase: 'blocked', event: 'relay', relayBytes: 123 });
  assert.doesNotMatch(JSON.stringify(value), /secret/);
  assert.throws(() => timeline.record('secret', 'command'));
  assert.throws(() => timeline.record('idle', 'end', { relayBytes: -1 }));
  value.items.length = 0;
  assert.equal(timeline.snapshot().items.length, 2);
});

test('idle scope requires exact zero host/payload increments and never claims model wake measurement', () => {
  const before = baseline();
  assert.equal(assertIdle(before, { ...before }).modelTurns, null);
  assert.throws(() => assertIdle(before, { ...before, relayBytes: 101 }), /relay payload/);
  assert.throws(() => assertIdle(before, { ...before, hostRequests: 11 }), /host requests/);
  assert.throws(() => counterDelta(before, { ...before, instance: 'replacement' }), /restart/);
  assert.throws(() => counterDelta(before, { ...before, sentLiveBytes: 0 }), /reset/);
});

test('direct proof requires bidirectional reliable and live bytes without relay payload', () => {
  const before = baseline();
  const after = Object.fromEntries(Object.entries(before).map(([key, value]) =>
    [key, key.endsWith('Bytes') && key !== 'relayBytes' ? value + 8 : value]));
  assertDirectWork(before, after);
  assert.throws(() => assertDirectWork(before, { ...after, receivedLiveBytes: before.receivedLiveBytes }), /live work/);
  assert.throws(() => assertDirectWork(before, { ...after, relayBytes: before.relayBytes + 1 }), /relay payload/);
});

const proof = () => ({ commandApplied: true, remoteRead: true, operationIdentityPreserved: true, signalDelivered: true, cameraDelivered: true });
function fakeApplication({ kind = 'direct' } = {}) {
  const state = { ...baseline(), kind };
  const calls = [];
  const adapter = {
    faults: { restoreUdp: async () => calls.push('udp-restored'), impair: async () => calls.push('impaired'), restoreImpairment: async () => calls.push('impairment-restored') },
    snapshot: async () => ({ ...state }),
    exercise: async () => {
      calls.push('work');
      if (state.kind === 'relay') state.relayBytes += 10;
      for (const key of ['sentReliableBytes', 'receivedReliableBytes', 'sentLiveBytes', 'receivedLiveBytes']) state[key] += 10;
      return proof();
    },
    networkChange: async () => { calls.push('network-event'); return { type: 'connection-change', observed: true }; },
    waitForDirect: async () => { calls.push('direct'); state.kind = 'direct'; },
    reloadAndVerify: async () => { calls.push('reload'); return proof(); },
    settle: async () => calls.push('settle'),
    cleanup: async () => calls.push('cleanup'),
  };
  return { adapter, calls, state };
}

test('upgrade contract proves fallback before restoring packets, observed event, direct work, reload and closed idle', async () => {
  const { adapter, calls } = fakeApplication({ kind: 'relay' });
  const result = await runNetworkScenario(adapter, { profile: 'relay-upgrade', idleMs: 1000 });
  assert.equal(result.success, true);
  assert.deepEqual(calls, ['work', 'udp-restored', 'network-event', 'direct', 'work', 'reload', 'direct', 'settle', 'cleanup']);
  assert.equal(result.idle.delta.relayBytes, 0);
  assert.equal(result.idle.modelTurns, null);
  assert.ok(result.idle.observedMs >= 1000);
});

test('an unobserved event or absent camera proof cannot qualify recovery', async () => {
  for (const missing of ['event', 'camera']) {
    const { adapter, calls } = fakeApplication({ kind: 'relay' });
    if (missing === 'event') adapter.networkChange = async () => ({ type: 'connection-change', observed: false });
    else adapter.exercise = async () => ({ ...proof(), cameraDelivered: false });
    await assert.rejects(runNetworkScenario(adapter, { profile: 'relay-upgrade', idleMs: 1000 }), error => {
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
    await assert.rejects(runNetworkScenario(adapter, { profile: 'freeze', pauseMs: 1000, idleMs: 1000, signal: stop.signal }), error => {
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
  await assert.rejects(runNetworkScenario(adapter, { profile: 'idle', idleMs: 1000 }), error => {
    assert.equal(error.networkReport.idle.before.hostRequests, 10);
    assert.equal(error.networkReport.idle.after.hostRequests, 11);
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
  adapter.requestsBetween = async (before, after) => [{ sequence: after.hostRequests, receivedAt: 1, method: 'POST', category: 'snapshot', surface: 'page' }];
  await assert.rejects(runNetworkScenario(adapter, { profile: 'idle', idleMs: 1000 }), error => {
    assert.match(error.message, /^Idle segment made host requests: #11 POST snapshot \(page\)/);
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

test('settle observes a scheduled checkpoint before measuring the same quiet interval', async () => {
  let clock = 0, requests = 5;
  const tail = [];
  const checkpoint = () => ({ network: clock < 6750, checkpoint: {
    evaluating: false, scheduled: clock < 5500, writing: clock >= 5500 && clock < 6750,
    auditScheduled: true, auditing: false,
  }, controlSnapshot: false });
  const value = await waitForHostQuiet({
    counters: async () => ({ instance: 'i', httpRequests: requests, requestActivity: { items: tail.slice() } }),
    pendingWork: async () => ({ browser: checkpoint(), native: { network: false } }),
    now: () => clock, wait: async ms => {
      clock += ms;
      if ([5500, 6500, 6750].includes(clock)) tail.push({ sequence: ++requests, category: clock === 6500 ? 'snapshot' : 'host-sync' });
    },
  });
  assert.equal(value.quiet, true);
  assert.equal(value.waitedMs, 8750, 'the original 2s quiet interval starts after observed completion, not a fixed extra sleep');
  assert.equal(value.tailRequests, 3);
  assert.equal(value.workTransitions[0].participants.browser.checkpoint.scheduled, true);
  assert.equal(value.workTransitions.at(-1).participants.browser.network, false);
  assert.equal(value.workTransitions.at(-1).participants.browser.checkpoint.auditScheduled, true, 'local audit timers are reported without delaying network idle');
  assert.doesNotThrow(() => assertNoPendingNetworkWork(value));
});

test('a checkpoint scheduled beyond settle plus idle fails at the existing settlement timeout', async () => {
  let clock = 0;
  const value = await waitForHostQuiet({
    counters: async () => ({ instance: 'i', httpRequests: 0 }),
    pendingWork: async () => ({ browser: { network: clock < 60_000, checkpoint: { scheduled: true } } }),
    now: () => clock, wait: async ms => { clock += ms; },
  });
  assert.equal(value.quiet, false);
  assert.equal(value.waitedMs, 30_000);
  assert.equal(value.tailRequests, 0);
  assert.throws(() => assertNoPendingNetworkWork(value), /Network work did not settle:.*scheduled/);
});

test('missing network-work diagnostics cannot manufacture an idle participant', async () => {
  await assert.rejects(waitForHostQuiet({
    counters: async () => ({ instance: 'i', httpRequests: 0 }),
    pendingWork: async () => ({ browser: {} }),
  }), /Pending network work must be explicitly reported/);
});

test('release anchor rejects changed bytes and traversal without launching the application', async t => {
  const root = await mkdtemp(join(tmpdir(), 'network-anchor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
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
  const root = await mkdtemp(join(tmpdir(), 'network-mounts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await prepareMountTargets(root);
  assert.deepEqual(await readdir(join(root, 'dist')), []);
  assert.deepEqual(await readdir(join(root, 'server/public')), []);
  await writeFile(join(root, 'server/public/retained'), 'qualified bytes');
  await prepareMountTargets(root);
  assert.equal(await readFile(join(root, 'server/public/retained'), 'utf8'), 'qualified bytes');
});

test('manual qualification selects product metadata without replacing the newer harness', async t => {
  const root = await mkdtemp(join(tmpdir(), 'network-version-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'dist'));
  await writeFile(join(root, 'package.json'), JSON.stringify({ version: '2.0.0' }));
  await writeFile(join(root, 'dist/manifest.json'), JSON.stringify({ version: '1.0.0' }));
  assert.equal(await selectedProductVersion(root), '1.0.0');
  assert.equal(JSON.parse(await readFile(join(root, 'package.json'))).version, '2.0.0');
  await writeFile(join(root, 'dist/manifest.json'), JSON.stringify({ version: '../private' }));
  await assert.rejects(selectedProductVersion(root));
});

test('transport counters and revision come from the same synchronous snapshot turn', async () => {
  const participation = { status: { connectionRevision: 8 }, diagnostics() {
    const links = [{ peerId: 'private-peer', kind: 'relay', sentReliableBytes: 12,
      receivedReliableBytes: 13, sentLiveBytes: 14, receivedLiveBytes: 15 }];
    queueMicrotask(() => { participation.status.connectionRevision = 9; });
    return Promise.resolve(links);
  } };
  const value = await authenticatedTransportSnapshot(participation, 'private-peer');
  assert.equal(participation.status.connectionRevision, 9);
  assert.equal(value.connectionRevision, 8);
  assert.equal(value.sentReliableBytes, 12);
  assert.equal(value.kind, 'relay');
  assert.equal(value.browserLinks, 1);
  assert.equal(value.otherLinks, 0);
  assert.equal(value.peerId, undefined);
});

test('with a session, byte counters come from its authenticated links and only the route kind from the controller', async () => {
  const links = [{ peerId: 'browser', sentReliableBytes: 12, receivedReliableBytes: 13, sentLiveBytes: 14, receivedLiveBytes: 15,
    signalRejections: { total: 0, clockSkew: 0, expired: 0, unauthorized: 0, duplicate: 0, capacity: 0 } }];
  const session = { status: { connectionRevision: 8 }, diagnostics() { return Promise.resolve(links); } };
  // The controller reports a route kind and deliberately different counters, which must never be used.
  const controller = { status: { connectionRevision: 99 }, diagnostics: async () => [{ peerId: 'browser', kind: 'direct',
    sentReliableBytes: 1000, receivedReliableBytes: 1000, sentLiveBytes: 1000, receivedLiveBytes: 1000 }] };
  const value = await authenticatedTransportSnapshot(controller, 'browser', session);
  assert.deepEqual(value, { connectionRevision: 8, browserLinks: 1, otherLinks: 0, kind: 'direct',
    sentReliableBytes: 12, receivedReliableBytes: 13, sentLiveBytes: 14, receivedLiveBytes: 15 });
  assert.equal(links[0].kind, undefined, 'the session diagnostic object is copied, never mutated');
  assert.equal(value.peerId, undefined);
  assert.equal(authenticatedRouteMatches(value, 'direct', 7), true);
  assert.equal(authenticatedRouteMatches(value, 'direct', 8), false, 'the session revision gates a route change, not the controller revision');
});

test('missing live counters and an unreported route stay absent instead of becoming synthetic zeros', async () => {
  // A route without live instrumentation omits the live byte fields; the helper preserves that absence.
  const session = { status: { connectionRevision: 2 }, diagnostics: async () => [{ peerId: 'browser', sentReliableBytes: 5, receivedReliableBytes: 6 }] };
  const quiet = { diagnostics: async () => [] };
  const value = await authenticatedTransportSnapshot(quiet, 'browser', session);
  assert.equal(value.sentReliableBytes, 5); assert.equal(value.receivedReliableBytes, 6);
  assert.equal(value.sentLiveBytes, undefined); assert.equal(value.receivedLiveBytes, undefined);
  assert.equal(value.kind, undefined, 'no controller route means no fabricated kind');
  assert.notEqual(value.sentLiveBytes, 0);
  assert.equal(authenticatedRouteMatches(value, 'direct'), false);
  // With no authenticated session link the snapshot is the explicit unknown route, with no counters at all.
  const none = await authenticatedTransportSnapshot({ diagnostics: async () => [{ peerId: 'browser', kind: 'direct' }] }, 'browser',
    { status: { connectionRevision: 3 }, diagnostics: async () => [] });
  assert.deepEqual(none, { connectionRevision: 3, browserLinks: 0, otherLinks: 0, kind: 'unknown' });
  // A controller-only route for a peer the session never authenticated cannot add a link or a counter.
  await assert.rejects(authenticatedTransportSnapshot({ diagnostics: async () => [] }, 'browser',
    { status: { connectionRevision: 1 }, diagnostics: async () => [{ peerId: 'browser' }, { peerId: 'other' }] }), /UNEXPECTED_LINK_SET/);
});

test('unrelated peers and duplicate browser links cannot qualify the single-peer fixture epoch', async () => {
  const make = links => ({ status: { connectionRevision: 1 }, diagnostics: () => Promise.resolve(links) });
  await assert.rejects(authenticatedTransportSnapshot(make([{ peerId: 'browser' }, { peerId: 'other' }]), 'browser'), /UNEXPECTED_LINK_SET/);
  await assert.rejects(authenticatedTransportSnapshot(make([{ peerId: 'browser' }, { peerId: 'browser' }]), 'browser'), /UNEXPECTED_LINK_SET/);
});

test('old, reused or incomplete operation evidence cannot prove a fresh browser command', () => {
  const peer = 'ab'.repeat(32);
  // The page's operation inspection: its own operation, local materialization and a retention receipt from a peer.
  const status = (id, { materialized = 'accepted', retained = peer } = {}) => `Operation: ${id}\nProposal: ${'cd'.repeat(32)}\nStored locally: true\n`
    + `Materialized locally: ${materialized} (revisable)\nRetained by peers: ${retained}`;
  assert.equal(currentOperationApplied('old', 'old', status('old')), false, 'a reused operation ID is never fresh');
  assert.equal(currentOperationApplied('old', 'new', status('old')), false, 'the previous operation\'s evidence is not this command\'s');
  assert.equal(currentOperationApplied('old', 'new', 'new: Saved. 1 peer retention receipt(s) observed.'), false, 'the removed saved/applied labels prove nothing');
  assert.equal(currentOperationApplied('old', 'new', 'new: Applied: accepted. 1 peer retention receipt(s) observed.'), false, 'the removed applied label proves nothing');
  assert.equal(currentOperationApplied('old', 'new', status('new', { materialized: 'pending' })), false, 'local materialization must be accepted');
  assert.equal(currentOperationApplied('old', 'new', status('new', { materialized: 'rejected' })), false);
  assert.equal(currentOperationApplied('old', 'new', status('new', { retained: 'none' })), false, 'peer retention must be an observed 64-hex signer');
  assert.equal(currentOperationApplied('old', 'new', status('new', { retained: 'ab'.repeat(16) })), false, 'a truncated retention signer is not evidence');
  assert.equal(currentOperationApplied('old', 'new', `Operation: new\nStored locally: true\nMaterialized locally: accepted (revisable)`), false, 'no retention evidence');
  assert.equal(currentOperationApplied('old', '', status('')), false);
  assert.equal(currentOperationApplied('old', undefined, status('new')), false);
  assert.equal(currentOperationApplied('old', 'new', undefined), false);
  assert.equal(currentOperationApplied('old', 'new', status('new')), true);
});

test('hidden work rejects relay recovery, route replacement and payload fallback but records metadata requests', () => {
  const before = { ...baseline(), kind: 'direct', connectionRevision: 3 };
  assert.throws(() => assertHiddenDirectPath(before, { ...before, kind: 'relay', connectionRevision: 5, relayBytes: 232408 }), /lost authenticated direct/);
  assert.throws(() => assertHiddenDirectPath(before, { ...before, connectionRevision: 4 }), /replaced/);
  assert.throws(() => assertHiddenDirectPath(before, { ...before, relayBytes: 101 }), /relay fallback/);
  assert.equal(assertHiddenDirectPath(before, { ...before, hostRequests: 12 }).hostRequests, 2);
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
  const dir = await mkdtemp(join(tmpdir(), 'network-progress-permissions-'));
  try {
    const path = join(dir, 'progress.json');
    await progressWriter(path)({ state: 'idle-observation-open', elapsedMs: 5, modelTurns: null });
    assert.equal((await stat(path)).mode & 0o777, 0o644);
    assert.equal((await stat(dir)).mode & 0o077, 0);
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { state: 'idle-observation-open', elapsedMs: 5, modelTurns: null });
    assert.deepEqual(await readdir(dir), ['progress.json']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('reopen cannot qualify a cached direct route or a new non-direct route', () => {
  assert.equal(authenticatedRouteMatches({ kind: 'direct', connectionRevision: 6 }, 'direct', 6), false);
  assert.equal(authenticatedRouteMatches({ kind: 'relay', connectionRevision: 8 }, 'direct', 6), false);
  assert.equal(authenticatedRouteMatches({ kind: 'unknown', connectionRevision: 7 }, 'direct', 6), false);
  assert.equal(authenticatedRouteMatches({ kind: 'direct', connectionRevision: 8 }, 'direct', 6), true);
});


test('release anchor rejects symlink artifacts even when external bytes match the manifest', async t => {
  const root = await mkdtemp(join(tmpdir(), 'network-anchor-symlink-'));
  t.after(() => rm(root, { recursive: true, force: true }));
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

test('a route recorded after the session link authenticates still satisfies the wait', async () => {
  // Kernel order: the session counts the authenticated relay link and bumps its
  // revision first; participation records the route kind only once the link's
  // first facts are sent and the link is handed back.
  const sessionListeners = new Set(), participationListeners = new Set(), links = [], routes = [];
  const session = { status: { connectionRevision: 4 }, diagnostics: async () => links,
    onStatus(listener) { sessionListeners.add(listener); listener(session.status); return () => sessionListeners.delete(listener); } };
  const participation = { status: { connectionRevision: 2 }, diagnostics: async () => routes,
    onStatus(listener) { participationListeners.add(listener); listener(participation.status); return () => participationListeners.delete(listener); } };
  const snapshot = () => authenticatedTransportSnapshot(participation, 'browser', session);
  const waiting = awaitAuthenticatedRoute({ session, participation, snapshot, timeoutMs: 1000,
    matches: value => authenticatedRouteMatches(value, 'relay', 4) });
  links.push({ peerId: 'browser', sentReliableBytes: 1, receivedReliableBytes: 1 });
  session.status = { connectionRevision: 5 }; for (const listener of sessionListeners) listener(session.status);
  await new Promise(resolve => setTimeout(resolve, 20));
  routes.push({ peerId: 'browser', kind: 'relay', reason: 'direct_timeout' });
  participation.status = { connectionRevision: 3 }; for (const listener of participationListeners) listener(participation.status);
  const value = await waiting;
  assert.equal(value.kind, 'relay'); assert.equal(value.connectionRevision, 5);
  assert.equal(sessionListeners.size + participationListeners.size, 0, 'the wait releases both subscriptions');
  await assert.rejects(awaitAuthenticatedRoute({ session, participation, snapshot, timeoutMs: 50, matches: value => authenticatedRouteMatches(value, 'direct') }),
    /NETWORK_QUALIFICATION_ROUTE_TIMEOUT/);
});
