import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { createTransportDiagnostics, readTransportDiagnostics, TRANSPORT_DIAGNOSTIC_LIMIT } from '../../session/transport-diagnostics.mjs';

const id = 'a'.repeat(3904), other = 'b'.repeat(3904);
const link = (overrides = {}) => ({ peerId: id, connectionId: 'link-1', phase: 'connected', kind: 'direct', reason: null, ...overrides });

/** A page owner serving `rtc.links` and pushing `{ topic: 'rtc', links }`. */
function owner(read = async () => [link()]) {
  const listeners = new Set();
  let calls = 0;
  const source = { extensions: {
    async call(name) { if (name !== 'rtc.links') throw Object.assign(Error('refused'), { code: 'LOG_OWNER_METHOD_REFUSED' }); calls++; return read(); },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  } };
  return { source, get calls() { return calls; }, get listeners() { return listeners.size; },
    push(links) { for (const fn of listeners) fn({ topic: 'rtc', links }); },
    other(notice) { for (const fn of listeners) fn(notice); } };
}

test('the page\'s direct links are read once, then follow what the owner pushes, without polling', async t => {
  const o = owner(), view = createTransportDiagnostics(o.source);
  t.after(() => view.close());
  const first = await view.refresh();
  assert.equal(o.calls, 1);
  assert.equal(first.state, 'available');
  assert.equal(first.phase, 'connected');
  assert.equal(first.authenticatedPeers, 1);
  assert.deepEqual(first.connections.map(c => [c.link, c.kind, c.reason]), [[1, 'direct', null]]);
  o.push([link({ phase: 'connecting', kind: 'unknown' })]);
  assert.equal(view.status().phase, 'connecting');
  assert.equal(view.status().authenticatedPeers, 0);
  o.push([link({ phase: 'failed', kind: 'relay', reason: 'direct_timeout' })]);
  assert.equal(view.status().phase, 'disconnected');
  assert.deepEqual(view.status().connections.map(c => [c.kind, c.reason]), [['relay', 'direct_timeout']]);
  o.other({ topic: 'admission', state: {} });
  assert.equal(view.status().connections.length, 1);
  assert.equal(o.calls, 1, 'pushes need no further reads');
});

test('only well-formed links are reported, with bounded metadata and never the key or anything else', async () => {
  const o = owner(async () => [link({ phase: 'failed', reason: 'direct_timeout', token: 'SECRET', sdp: 'SECRET', address: 'SECRET' }),
    link({ peerId: 'not-a-key' }), link({ peerId: other, phase: 'weird' }), link({ peerId: other, phase: 'failed', reason: 'SECRET-reason' })]);
  const view = createTransportDiagnostics(o.source), report = await view.refresh();
  assert.deepEqual(report.connections.map(c => [c.kind, c.reason]), [['relay', 'direct_timeout'], ['relay', null]]);
  assert.equal(report.limited, true);
  const serialized = JSON.stringify(report);
  for (const privateValue of [id, other, 'SECRET', 'token', 'sdp', 'address']) assert.equal(serialized.includes(privateValue), false);
  assert(Object.isFrozen(report)); assert(Object.isFrozen(report.connections)); assert(Object.isFrozen(report.connections[0]));
  view.close();
  assert.equal(o.listeners, 0);
});

test('peer descriptions come only from the supplied local lookup, use a closed vocabulary and never expose the key', async () => {
  const o = owner(), seen = [];
  let next = { role: 'agent', handle: 'notekeeper' };
  const view = createTransportDiagnostics(o.source, { describePeer: peerId => { seen.push(peerId); return next; } });
  const report = await view.refresh();
  assert.deepEqual(report.connections[0].peer, { role: 'agent', handle: 'notekeeper', label: null, email: null, administrator: null });
  assert.equal(seen.at(-1), id);
  next = { role: 'own-device', label: 'added Nov 3, 2026', email: 'leak@example.test', handle: 'leak', administrator: true };
  assert.deepEqual(view.status().connections[0].peer, { role: 'own-device', handle: null, label: 'added Nov 3, 2026', email: null, administrator: true });
  next = { role: 'member', email: 'friend@example.test', administrator: 'yes' };
  assert.deepEqual(view.status().connections[0].peer, { role: 'member', handle: null, label: null, email: 'friend@example.test', administrator: null });
  for (const bad of [{ role: 'admin' }, { role: 'agent', handle: 'Not A Handle' }, { role: 'member', email: 'no at sign' }, { role: 'own-device', label: 'line\nbreak' }, null, 'agent']) {
    next = bad;
    const peer = view.status().connections[0].peer;
    assert.ok(peer.role === 'unknown' || peer.handle === null && peer.email === null && peer.label === null, JSON.stringify(bad));
  }
  const thrower = createTransportDiagnostics(o.source, { describePeer: () => { throw Error('SECRET'); } });
  await thrower.refresh();
  assert.equal(thrower.status().connections[0].peer.role, 'unknown');
  thrower.close(); view.close();
  assert.throws(() => createTransportDiagnostics(o.source, { describePeer: 'notekeeper' }), /describePeer/);
});

test('a link list is capped before iterating an oversized sparse result', async () => {
  const values = new Array(1_000_000); values[0] = link();
  const view = createTransportDiagnostics(owner(async () => values).source), report = await view.refresh();
  assert.equal(report.connections.length, 1);
  assert.equal(report.limited, true);
  assert(report.connections.length <= TRANSPORT_DIAGNOSTIC_LIMIT);
  view.close();
});

test('concurrent refreshes share one read; a push during it wins over its late reply', async () => {
  let resolve;
  const o = owner(() => new Promise(done => { resolve = done; })), view = createTransportDiagnostics(o.source);
  const a = view.refresh(), b = view.refresh();
  assert.equal(a, b);
  await tick();
  assert.equal(o.calls, 1);
  o.push([]);
  resolve([link()]);
  const report = await a;
  assert.equal(report.connections.length, 0);
  assert.equal(report.authenticatedPeers, 0);
  view.close();
});

test('a read that takes too long reports timed_out; a failed one read_failed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slow = createTransportDiagnostics(owner(() => new Promise(() => {})).source, { timeoutMs: 100 });
  const reading = slow.refresh();
  t.mock.timers.tick(100);
  assert.equal((await reading).error, 'timed_out');
  slow.close();
  t.mock.timers.reset();
  const failing = createTransportDiagnostics(owner(async () => { throw Error('boom'); }).source);
  assert.equal((await failing.refresh()).error, 'read_failed');
  failing.close();
});

test('a page whose owner serves no links, or a source without an owner, is unavailable', async () => {
  const refusing = { extensions: { async call() { throw Object.assign(Error('refused'), { code: 'LOG_OWNER_METHOD_REFUSED' }); }, subscribe: () => () => {} } };
  const report = await readTransportDiagnostics(refusing);
  assert.equal(report.state, 'unavailable');
  assert.equal(report.error, null);
  assert.equal((await readTransportDiagnostics(undefined)).state, 'unavailable');
  assert.equal((await readTransportDiagnostics({ status: { connectedPeers: [id] } })).state, 'unavailable');
});

test('close detaches the push and ends the report', async () => {
  const o = owner(), controller = new AbortController(), view = createTransportDiagnostics(o.source, { signal: controller.signal });
  await view.refresh();
  const seen = [];
  view.onChange(report => seen.push(report.state));
  controller.abort();
  assert.equal(view.status().state, 'closed');
  assert.equal(o.listeners, 0);
  o.push([link()]);
  assert.equal(view.status().connections.length, 0);
  assert.deepEqual(seen, ['available', 'closed']);
  assert.throws(() => createTransportDiagnostics(o.source, { timeoutMs: 0 }), /deadline/);
});
