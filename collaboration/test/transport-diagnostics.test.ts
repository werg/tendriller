import test from 'node:test';
import assert from 'node:assert/strict';
import { createTransportDiagnostics, readTransportDiagnostics } from '../../session/transport-diagnostics.ts';
import type { TransportPeerDescription } from '../../contract/transport-diagnostics.d.mts';

interface PeerLink {
  peer: string;
  since?: number;
  reasons: string[];
  facts?: Record<string, unknown>;
  [key: string]: unknown;
}

const id = 'a'.repeat(3904), other = 'b'.repeat(3904);
const link = (overrides: Partial<PeerLink> = {}): PeerLink => ({ peer: id, since: 1, reasons: ['neighbour'], facts: {}, ...overrides });

/** A page session whose peer mesh lists its links (`session.peers`) and pushes each change. */
function mesh(initial: PeerLink[] = [link()], { enabled = true } = {}) {
  const listeners = new Set<(peers: PeerLink[]) => void>();
  let current = initial, reads = 0;
  const source = {
    peers: {
      get enabled() { return enabled; },
      list() { reads++; return current; },
      onChange(fn: (peers: PeerLink[]) => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    },
  };
  return {
    source,
    get reads() { return reads; },
    get listeners() { return listeners.size; },
    push(peers: PeerLink[]) { current = peers; for (const fn of listeners) fn(peers); },
  };
}

test('the page\'s direct links are read from the mesh, then follow what it pushes, without polling', async t => {
  const m = mesh(), view = createTransportDiagnostics(m.source);
  t.after(() => view.close());
  const first = await view.refresh();
  assert.equal(first.state, 'available');
  assert.equal(first.phase, 'connected');
  assert.equal(first.authenticatedPeers, 1);
  assert.deepEqual(first.connections.map(c => [c.link, c.via]), [[1, ['neighbour']]]);
  const reads = m.reads;
  m.push([link({ reasons: ['group:window:7', 'requested'] }), link({ peer: other, reasons: ['accepted'] })]);
  assert.deepEqual(view.status().connections.map(c => c.via), [['group', 'requested'], ['accepted']]);
  assert.equal(view.status().authenticatedPeers, 2);
  m.push([]);
  assert.equal(view.status().phase, 'disconnected');
  assert.equal(view.status().authenticatedPeers, 0);
  assert.equal(m.reads, reads, 'pushes need no further reads');
});

test('only well-formed links are reported, with bounded metadata and never the key, a group name or anything else', async () => {
  const m = mesh([
    link({ reasons: ['group:SECRET-topic', 'SECRET-reason'], token: 'SECRET', sdp: 'SECRET', address: 'SECRET' }),
    link({ peer: 'not-a-key' }),
    link({ peer: id }),
  ]);
  const view = createTransportDiagnostics(m.source), report = await view.refresh();
  assert.deepEqual(report.connections.map(c => c.via), [['group']]);
  assert.equal(report.limited, true);
  const serialized = JSON.stringify(report);
  for (const privateValue of [id, 'SECRET', 'token', 'sdp', 'address']) assert.equal(serialized.includes(privateValue), false);
  assert(Object.isFrozen(report)); assert(Object.isFrozen(report.connections)); assert(Object.isFrozen(report.connections[0]));
  view.close();
  assert.equal(m.listeners, 0);
});

test('peer descriptions come only from the supplied local lookup, use a closed vocabulary and never expose the key', async () => {
  const m = mesh(), seen: string[] = [];
  let next: unknown = { role: 'agent', handle: 'notekeeper' }; // also set to deliberately bad descriptions below
  const view = createTransportDiagnostics(m.source, {
    describePeer: (peerId: string) => { seen.push(peerId); return next as TransportPeerDescription | null | undefined; },
  });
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
    assert.ok(peer.role === 'unknown' || (peer.handle === null && peer.email === null && peer.label === null), JSON.stringify(bad));
  }
  const thrower = createTransportDiagnostics(m.source, { describePeer: () => { throw Error('SECRET'); } });
  await thrower.refresh();
  assert.equal(thrower.status().connections[0].peer.role, 'unknown');
  thrower.close(); view.close();
  assert.throws(() => createTransportDiagnostics(m.source, { describePeer: 'notekeeper' } as unknown as Parameters<typeof createTransportDiagnostics>[1] /* deliberately not a function */), /describePeer/);
});

test('a session without a mesh, or a source without a session, is unavailable', async () => {
  const off = await readTransportDiagnostics(mesh([], { enabled: false }).source);
  assert.equal(off.state, 'unavailable');
  assert.equal(off.authenticatedPeers, null);
  assert.equal(off.error, null);
  assert.equal((await readTransportDiagnostics(undefined)).state, 'unavailable');
  assert.equal((await readTransportDiagnostics({ status: { connectedPeers: [id] } } as unknown as Parameters<typeof readTransportDiagnostics>[0] /* deliberately a session with no peers */)).state, 'unavailable');
});
