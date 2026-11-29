// Admin checkpoint writer: the rule, the backoff ranges, suppression, no retry, and a storm
// simulation (3 admin browsers, one a phone, plus the agent) under 1 op/s and bursts for one
// simulated hour against a host that applies the same acceptance rules as server/src/app-snapshot.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHECKPOINT_DEFAULTS, backoffDelay, checkpointDecision, createCheckpointWriter } from '../../session/checkpoint-writer.mjs';

test('the rule: floor, interval, backstops, benefit against cost, and the upload cap', () => {
  const base = { uOps: 100, uBytes: 100 * 1024, uMs: 600, hostOps: 50, coldBucket: 0, exportMs: 50, uploadBytes: 2 * 1024 * 1024, sinceLastMs: Infinity };
  assert.deepEqual(checkpointDecision({ ...base, uOps: 15 }), { write: false, reason: 'floor' });
  assert.deepEqual(checkpointDecision({ ...base, sinceLastMs: 1000 }), { write: false, reason: 'interval' });
  assert.deepEqual(checkpointDecision({ ...base, coldBucket: 3, hostAgeMs: 60_000 }), { write: false, reason: 'host_recent' }, 'the host holds a checkpoint younger than its interval');
  assert.deepEqual(checkpointDecision({ ...base, uOps: 2000, hostAgeMs: 60_000 }), { write: true, reason: 'backstop' }, 'unless the host backstop applies');
  assert.deepEqual(checkpointDecision(base), { write: false, reason: 'cost' }, 'a 2 MB upload for 100 ops nobody visits for');
  assert.deepEqual(checkpointDecision({ ...base, coldBucket: 3 }), { write: true, reason: 'benefit' }, 'many cold visits pay for it');
  assert.deepEqual(checkpointDecision({ ...base, hostOps: -1 }), { write: true, reason: 'backstop' }, 'the host serves none');
  assert.deepEqual(checkpointDecision({ ...base, uOps: 2000 }), { write: true, reason: 'backstop' });
  assert.deepEqual(checkpointDecision({ ...base, uBytes: 8 * 1024 * 1024 }), { write: true, reason: 'backstop' });
  assert.deepEqual(checkpointDecision({ ...base, uMs: 2000 }), { write: true, reason: 'backstop' });
  assert.deepEqual(checkpointDecision({ ...base, hostOps: -1, uploadBytes: 16 * 1024 * 1024 }), { write: false, reason: 'too_large' });
});

test('backoff: agent [0, W), desktop [0, W·n), phone W + [0, W·n)', () => {
  const W = 10_000;
  assert.equal(backoffDelay({ kind: 'agent', admins: 4, windowMs: W, random: () => 0.999 }) < W, true);
  assert.equal(Math.round(backoffDelay({ kind: 'desktop', admins: 4, windowMs: W, random: () => 0.5 })), 20_000);
  assert.equal(Math.round(backoffDelay({ kind: 'phone', admins: 4, windowMs: W, random: () => 0 })), W);
  assert.equal(Math.round(backoffDelay({ kind: 'desktop', admins: 0, windowMs: W, random: () => 0.5 })), 5000, 'n counts this device');
});

/** Discrete-event clock: timers fire in time order, with microtasks drained between them. */
function simulation() {
  let clock = 0, seq = 0;
  const timers = new Map();
  const setTimer = (fn, ms) => { const id = ++seq; timers.set(id, { at: clock + Math.max(0, ms), fn, id }); return id; };
  const clearTimer = id => { timers.delete(id); };
  const sleep = ms => new Promise(resolve => setTimer(resolve, ms));
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
  async function runUntil(end) {
    for (;;) {
      await flush();
      let next = null;
      for (const timer of timers.values()) if (timer.at <= end && (!next || timer.at < next.at || timer.at === next.at && timer.id < next.id)) next = timer;
      if (!next) { clock = end; return; }
      timers.delete(next.id);
      clock = next.at;
      next.fn();
    }
  }
  return { now: () => clock, setTimer, clearTimer, sleep, runUntil, flush };
}

function seeded(seed) {
  let x = seed >>> 0;
  return () => { x = (x * 1664525 + 1013904223) >>> 0; return x / 2 ** 32; };
}

test('storm: three admin browsers and the agent under bursts write about one checkpoint per trigger, mostly the agent', async () => {
  const sim = simulation();
  const HOST_LATENCY = 1000, PUSH = 300, SYNC = 200;
  let ops = 0;
  const host = { stored: null, accepted: [], rejected: [] };
  const meta = () => ({ snapshotOps: host.stored?.opCount ?? -1, snapshotEpoch: 0, snapshotAt: host.stored?.at ?? 0, coldVisits: 2 });
  const accept = (name, opCount) => {
    const prev = host.stored, at = sim.now();
    if (prev && opCount < prev.opCount + 16) { host.rejected.push({ name, at, reason: 'stale' }); return { stored: false, reason: 'stale', currentOps: prev.opCount }; }
    if (prev && at - prev.at < 300_000 && opCount - prev.opCount < 2000) { host.rejected.push({ name, at, reason: 'rate' }); return { stored: false, reason: 'rate', currentOps: prev.opCount }; }
    host.stored = { opCount, at, name };
    host.accepted.push({ name, at, opCount });
    // The `changed` push makes every other watcher sync and read the new frontier.
    for (const w of writers) if (w.name !== name) sim.setTimer(() => w.writer.observe(meta()), PUSH);
    return { stored: true, opCount };
  };
  const uploadsBy = new Map();
  const kinds = [['agent', 'agent'], ['laptop', 'desktop'], ['desktop', 'desktop'], ['phone', 'phone']];
  const writers = kinds.map(([name, kind], i) => {
    const session = {
      identity: { publicKey: String(i).repeat(64) },
      genesis: { privateLog: true },
      status: { canAuthor: true, extensions: { history: 'current' } },
      isAdministrator: () => true,
      topic: topic => topic === '$admission' ? { snapshotTrust: 'administrators', admission: { mode: 'attested' } } : null,
      factIds: () => ({ size: ops }),
      exportFacts: async () => ({ encryptedEnvelopes: Array.from({ length: Math.min(ops, 50) }, () => new Uint8Array(800)) }),
      async exportMaterializedSnapshot() {
        const count = ops;
        await sim.sleep(50 + count / 20);
        const bytes = new Uint8Array(200 + count * 300);
        bytes.opCount = count;
        return bytes;
      },
    };
    const entry = { name, kind };
    entry.writer = createCheckpointWriter({
      session, kind, now: sim.now, setTimer: sim.setTimer, clearTimer: sim.clearTimer, random: seeded(7 + i * 101),
      counters: () => ({ 'kernel.materialize.ms': ops * 2 }),
      onlineAdmins: () => 3,
      sync: async () => { await sim.sleep(SYNC); entry.writer.observe(meta()); },
      upload: async bytes => {
        const list = uploadsBy.get(name) ?? [];
        list.push(sim.now()); uploadsBy.set(name, list);
        await sim.sleep(HOST_LATENCY);
        return accept(name, bytes.opCount);
      },
    });
    return entry;
  });

  const HOUR = 3_600_000;
  for (let second = 1; second <= HOUR / 1000; second++) {
    ops += 1 + (second % 30 === 0 ? 50 : 0);
    await sim.runUntil(second * 1000);
    // Each device's host sync after the writes: read the frontier, then evaluate.
    for (const w of writers) { w.writer.observe(meta()); await w.writer.evaluate(); }
  }
  await sim.runUntil(HOUR + 120_000);

  const stats = Object.fromEntries(writers.map(w => [w.name, w.writer.stats]));
  const total = key => Object.values(stats).reduce((sum, s) => sum + s[key], 0);
  const report = { intents: total('fired'), suppressed: total('suppressed'), uploads: total('uploads'), accepted: host.accepted.length, rejected: host.rejected.length, byWriter: stats };
  console.log('checkpoint storm', JSON.stringify(report));

  assert.ok(host.accepted.length >= 2, 'checkpoints are written under load');
  assert.ok(host.accepted.length <= 13, 'at most one accepted per 5 min (plus the first)');
  // Expected duplicates per trigger are at most L/W; allow 0.25 per accepted checkpoint plus one.
  assert.ok(host.rejected.length <= 0.25 * host.accepted.length + 1, `rejected uploads stay rare: ${JSON.stringify(report)}`);
  assert.equal(total('uploads'), host.accepted.length + host.rejected.length);
  for (const [name, times] of uploadsBy) {
    for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= CHECKPOINT_DEFAULTS.minIntervalMs, `${name} never uploads twice inside 5 min`);
  }
  const byAgent = host.accepted.filter(item => item.name === 'agent').length;
  assert.ok(byAgent / host.accepted.length >= 0.6, `the agent writes most checkpoints: ${JSON.stringify(report)}`);
  assert.equal(stats.phone.uploads <= 1, true, 'the phone, waiting longest, rarely writes');
});

test('a refusal moves the mark and is never retried; trust none and non-administrators never write', async () => {
  const sim = simulation();
  let ops = 40, trust = 'administrators', admin = true, uploads = 0;
  const session = {
    identity: { publicKey: 'a'.repeat(64) }, genesis: { privateLog: true }, status: {},
    isAdministrator: () => admin,
    topic: () => ({ snapshotTrust: trust, admission: { mode: 'attested' } }),
    factIds: () => ({ size: ops }),
    exportMaterializedSnapshot: async () => new Uint8Array(1000),
  };
  const writer = createCheckpointWriter({
    session, kind: 'agent', now: sim.now, setTimer: sim.setTimer, clearTimer: sim.clearTimer, random: () => 0.5, counters: () => ({}),
    sync: async () => {}, upload: async () => { uploads++; return { stored: false, reason: 'rate', currentOps: 10 }; },
  });
  writer.observe({ snapshotOps: -1 });
  await writer.evaluate();
  await sim.runUntil(60_000);
  assert.equal(uploads, 1);
  assert.equal(writer.stats.rejected, 1);
  ops += 100;
  await writer.evaluate();
  await sim.runUntil(120_000);
  assert.equal(uploads, 1, 'no retry inside the writer floor');

  for (const [t, a] of [['none', true], ['administrators', false]]) {
    trust = t; admin = a;
    const other = createCheckpointWriter({ session, kind: 'agent', now: sim.now, setTimer: sim.setTimer, clearTimer: sim.clearTimer, counters: () => ({}), sync: async () => {}, upload: async () => { uploads++; return { stored: true }; } });
    other.observe({ snapshotOps: -1 });
    await other.evaluate();
    await sim.runUntil(sim.now() + 60_000);
    assert.equal(other.stats.fired, 0, `${t}/${a ? 'admin' : 'not admin'} never fires`);
  }

  // Paranoid mode reads as trust none even if the field says otherwise.
  trust = 'administrators'; admin = true;
  session.topic = () => ({ snapshotTrust: 'administrators', admission: { mode: 'paranoid' } });
  const paranoid = createCheckpointWriter({ session, kind: 'agent', now: sim.now, setTimer: sim.setTimer, clearTimer: sim.clearTimer, counters: () => ({}), sync: async () => {}, upload: async () => ({ stored: true }) });
  paranoid.observe({ snapshotOps: -1 });
  await paranoid.evaluate();
  assert.equal(paranoid.stats.fired, 0);
});

test('a newer host checkpoint during the wait cancels the write', async () => {
  const sim = simulation();
  let uploads = 0;
  const session = {
    identity: { publicKey: 'b'.repeat(64) }, genesis: { privateLog: true }, status: {},
    isAdministrator: () => true, topic: () => ({ snapshotTrust: 'administrators', admission: {} }),
    factIds: () => ({ size: 100 }), exportMaterializedSnapshot: async () => new Uint8Array(10),
  };
  const writer = createCheckpointWriter({
    session, kind: 'desktop', onlineAdmins: () => 2, now: sim.now, setTimer: sim.setTimer, clearTimer: sim.clearTimer, random: () => 0.9,
    counters: () => ({}), sync: async () => {}, upload: async () => { uploads++; return { stored: true }; },
  });
  writer.observe({ snapshotOps: -1 });
  await writer.evaluate();
  assert.equal(writer.pending, true);
  await sim.runUntil(5_000);
  writer.observe({ snapshotOps: 99 });
  assert.equal(writer.pending, false);
  await sim.runUntil(60_000);
  assert.equal(uploads, 0);
  assert.equal(writer.stats.suppressed, 1);
});

for (const field of ['snapshot', 'controlSnapshot']) test(`a trusted ${field} audits before export and can publish the same facts after confirmation`, async () => {
  const sim = simulation();
  let audits = 0, exports = 0, uploads = 0;
  const session = {
    identity: { publicKey: 'c'.repeat(64) }, genesis: { privateLog: true }, status: { [field]: 'trusted' },
    isAdministrator: () => true, topic: () => ({ snapshotTrust: 'administrators', admission: {} }),
    factIds: () => ({ size: 40 }),
    async auditSnapshot() {
      if (++audits === 1) return 'incomplete';
      delete session.status[field];
      return 'confirmed';
    },
    async exportMaterializedSnapshot() { exports++; return new Uint8Array(100); },
  };
  const writer = createCheckpointWriter({
    session, kind: 'agent', now: sim.now, setTimer: sim.setTimer, clearTimer: sim.clearTimer, random: () => 0.5,
    counters: () => ({}), sync: async () => {}, upload: async () => { uploads++; return { stored: true, opCount: 40 }; },
  });
  try {
    writer.observe({ snapshotOps: -1 });
    await writer.evaluate();
    assert.equal(writer.stats.fired,0);
    assert.equal(writer.pendingWork.auditScheduled, true);
    assert.equal(writer.pendingWork.scheduled, false);
    await sim.runUntil(60_000);
    assert.equal(audits,1); assert.equal(exports,0);
    assert.equal(writer.pending, false, 'an incomplete local audit leaves no hidden pending timer');
    // Later sync has the needed facts. An incomplete audit must not suppress the next audit.
    await writer.evaluate();
    await sim.runUntil(120_000);
    assert.equal(audits,2); assert.equal(exports,0);
    await writer.evaluate();
    await sim.runUntil(130_000);
    assert.equal(exports,1); assert.equal(uploads,1,'no new operations are needed after the audit');
  } finally { writer.close(); }
});

test('an unavailable export does not mark unuploaded facts as attempted', async () => {
  const sim = simulation();
  let exports = 0, uploads = 0;
  const session = {
    identity: { publicKey: 'd'.repeat(64) }, genesis: { privateLog: true }, status: {},
    isAdministrator: () => true, topic: () => ({ snapshotTrust: 'administrators', admission: {} }),
    factIds: () => ({ size: 40 }),
    async exportMaterializedSnapshot() { return ++exports === 1 ? null : new Uint8Array(100); },
  };
  const writer = createCheckpointWriter({
    session, kind: 'agent', now: sim.now, setTimer: sim.setTimer, clearTimer: sim.clearTimer, random: () => 0.5,
    counters: () => ({}), sync: async () => {}, upload: async () => { uploads++; return { stored: true, opCount: 40 }; },
  });
  try {
    writer.observe({ snapshotOps: -1 });
    await writer.evaluate(); await sim.runUntil(10_000);
    assert.equal(exports,1); assert.equal(uploads,0);
    await writer.evaluate(); await sim.runUntil(20_000);
    assert.equal(exports,2); assert.equal(uploads,1);
  } finally { writer.close(); }
});

test('pending-work diagnostics span sampling, backoff and an unavailable export without starting work', async () => {
  const sim = simulation();
  let releaseSample, releaseExport, syncs = 0, exports = 0, uploads = 0;
  const sampled = new Promise(resolve => { releaseSample = resolve; });
  const exported = new Promise(resolve => { releaseExport = resolve; });
  const session = {
    identity: { publicKey: 'e'.repeat(64) }, genesis: { privateLog: true }, status: {},
    isAdministrator: () => true, topic: () => ({ snapshotTrust: 'administrators' }),
    factIds: () => ({ size: 40 }), exportFacts: () => sampled,
    exportMaterializedSnapshot: () => { exports++; return exported; },
  };
  const writer = createCheckpointWriter({ session, kind: 'agent', now: sim.now, setTimer: sim.setTimer, clearTimer: sim.clearTimer,
    random: () => 0.5, counters: () => ({}), sync: async () => { syncs++; }, upload: async () => { uploads++; return { stored: true }; } });
  try {
    writer.observe({ snapshotOps: -1 });
    const first = writer.evaluate();
    assert.equal(writer.pendingWork.evaluating, true);
    await writer.evaluate();
    assert.equal(writer.stats.fired, 0, 'a concurrent sync joins the existing evaluation');
    releaseSample({ encryptedEnvelopes: [new Uint8Array(100)] });
    await first;
    assert.equal(writer.pendingWork.evaluating, false);
    assert.equal(writer.pendingWork.scheduled, true);
    assert.equal(writer.stats.fired, 1, 'sampling creates only one tracked backoff timer');
    for (let i = 0; i < 20; i++) assert.equal(writer.pending, true);
    assert.equal(syncs, 0, 'diagnostic reads do not initiate sync');
    await sim.runUntil(10_000);
    assert.equal(writer.pendingWork.scheduled, false);
    assert.equal(writer.pendingWork.writing, true);
    assert.equal(writer.pending, true, 'timer completion does not conceal an in-flight export');
    assert.equal(syncs, 1); assert.equal(exports, 1); assert.equal(uploads, 0);
    releaseExport(null);
    await sim.flush();
    assert.equal(writer.pending, false, 'a null export clears pending work without a terminal upload event');
    assert.equal(writer.pendingWork.writing, false);
  } finally { releaseSample?.({ encryptedEnvelopes: [] }); releaseExport?.(null); writer.close(); }
});

for (const change of ['close', 'revoke', 'frontier']) test(`sampling rechecks ${change} before scheduling a checkpoint`, async () => {
  const sim = simulation();
  let releaseSample, administrator = true, syncs = 0;
  const sampled = new Promise(resolve => { releaseSample = resolve; });
  const session = {
    identity: { publicKey: 'f'.repeat(64) }, genesis: { privateLog: true }, status: {},
    isAdministrator: () => administrator, topic: () => ({ snapshotTrust: 'administrators' }),
    factIds: () => ({ size: 40 }), exportFacts: () => sampled,
    exportMaterializedSnapshot: async () => new Uint8Array(100),
  };
  const writer = createCheckpointWriter({ session, kind: 'agent', now: sim.now, setTimer: sim.setTimer, clearTimer: sim.clearTimer,
    random: () => 0.5, counters: () => ({}), sync: async () => { syncs++; }, upload: async () => ({ stored: true }) });
  try {
    writer.observe({ snapshotOps: -1 });
    const pass = writer.evaluate();
    if (change === 'close') writer.close();
    if (change === 'revoke') administrator = false;
    if (change === 'frontier') writer.observe({ snapshotOps: 40 });
    releaseSample({ encryptedEnvelopes: [] });
    await pass; await sim.runUntil(60_000);
    assert.equal(writer.stats.fired, 0);
    assert.equal(writer.pending, false);
    assert.equal(syncs, 0);
  } finally { releaseSample?.({ encryptedEnvelopes: [] }); writer.close(); }
});

test('close cancels scheduled work and prevents an in-flight export from uploading later', async () => {
  const sim = simulation();
  let releaseExport, syncs = 0, uploads = 0;
  const exported = new Promise(resolve => { releaseExport = resolve; });
  const session = {
    identity: { publicKey: '9'.repeat(64) }, genesis: { privateLog: true }, status: {},
    isAdministrator: () => true, topic: () => ({ snapshotTrust: 'administrators' }),
    factIds: () => ({ size: 40 }), exportMaterializedSnapshot: () => exported,
  };
  const create = () => createCheckpointWriter({ session, kind: 'agent', now: sim.now, setTimer: sim.setTimer, clearTimer: sim.clearTimer,
    random: () => 0.5, counters: () => ({}), sync: async () => { syncs++; }, upload: async () => { uploads++; return { stored: true }; } });
  const scheduled = create();
  scheduled.observe({ snapshotOps: -1 }); await scheduled.evaluate();
  scheduled.close(); await sim.runUntil(10_000);
  assert.equal(scheduled.pending, false); assert.equal(syncs, 0);
  const running = create();
  try {
    running.observe({ snapshotOps: -1 }); await running.evaluate(); await sim.runUntil(20_000);
    assert.equal(running.pendingWork.writing, true);
    running.close(); releaseExport(new Uint8Array(100)); await sim.flush();
    assert.equal(running.pending, false); assert.equal(syncs, 1); assert.equal(uploads, 0);
  } finally { releaseExport?.(null); running.close(); }
});
