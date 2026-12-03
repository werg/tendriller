import assert from 'node:assert/strict';
import test from 'node:test';
import { FactIdSet } from '@chronolog/peer-session/mirror';
import { participateApplication } from '../../session/participation.mjs';
import { neighboursOf, OVERLAY_LIMITS } from '../../session/overlay.mjs';
import { memorySyncEndpoint } from './helpers/sync-endpoint.mjs';

// docs/MULTI_TAB.md: every tab of a device networks for itself, under the shared device key, as
// its own connection instance. No leader, no follower, no paused state.

const DEVICE = '11'.repeat(1952), REMOTE = '22'.repeat(1952);
const tick = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, message, ms = 4000) {
  const deadline = Date.now() + ms;
  while (!check()) { if (Date.now() > deadline) assert.fail(message); await tick(); }
}

const noFacts = {
  genesis: { privateLog: false }, isWriter: () => true, onFacts: () => () => {}, factIds: () => new FactIdSet(),
  exportFactsById: () => ({ publicOps: [], encryptedEnvelopes: [], evidence: [] }), missingCasDependencies: () => [], async mergeFacts() {},
  isBlockedAuthor: () => false, member: () => null, snapshotCoveredFactIds: () => [], coveredFactIds: () => new Set(),
};
const idle = signal => new Promise(resolve => signal?.aborted ? resolve() : signal?.addEventListener('abort', resolve, { once: true }));

/** A host directory every tab advertises into, as the host keeps it: one entry per connection. */
function sharedHost() {
  const directory = new Map([[`${REMOTE}/remote-tab`, { peerId: REMOTE, instance: 'remote-tab', storageId: 'remote', routes: [{ kind: 'invitation', peerId: REMOTE, instance: 'remote-tab' }] }]]);
  const invites = [], watches = [], listeners = [];
  const peers = () => ({
    syncEndpoint: memorySyncEndpoint().endpoint,
    async discover() { return { peers: [...directory.values()].map(advertisement => ({ advertisement })) }; },
    async advertise(advertisement) { directory.set(`${advertisement.peerId}/${advertisement.instance}`, advertisement); return { advertisement }; },
    async withdraw(peerId, { instance }) { directory.delete(`${peerId}/${instance}`); },
    watchDiscovery(peerId, { signal, instance }) {
      watches.push({ peerId, instance });
      return { ready: Promise.resolve(), closed: Promise.resolve({ code: 1000, reason: '' }), close() {},
        notifications: { async *[Symbol.asyncIterator]() { yield { type: 'ready' }; await idle(signal); } } };
    },
    listenInvitations(peerId, { signal, instance }) {
      listeners.push({ peerId, instance });
      return { ready: Promise.resolve(), closed: Promise.resolve({ code: 1000, reason: '' }), close() {},
        invitations: { async *[Symbol.asyncIterator]() { await idle(signal); } } };
    },
    async invite(peerId, invitation, { instance }) { invites.push({ to: `${peerId}/${instance}`, from: `${invitation.requesterPeerId}/${invitation.requesterInstance}` }); },
    rendezvous() { return { ready: Promise.resolve({ role: 'offerer', session: 's' }), close() {} }; },
    relay() { throw new Error('unused'); },
  });
  return { directory, invites, watches, listeners, peers };
}

function tab(host) {
  const abort = new AbortController();
  const session = {
    ...noFacts,
    identity: { publicKey: DEVICE }, device: { storageId: 'device-store', identity: { publicKey: DEVICE } },
    signal: abort.signal, isReader: key => key === REMOTE, onChange: () => () => {},
    async connectPeer({ connection }) {
      const link = new AbortController();
      return { signal: link.signal, async close() { link.abort(); await connection.close(); } };
    },
  };
  const controller = participateApplication(session, { peers: host.peers(), passiveDialDelayMs: 0, directTimeoutMs: 200,
    async openDirectConnection() { return { async close() {}, send() {} }; } });
  return { controller, async close() { await controller.close(); abort.abort(); } };
}

test('two tabs of one device each open their own sockets and link the remote device; closing either leaves the other linked', async () => {
  const host = sharedHost();
  const a = tab(host), b = tab(host);
  try {
    await until(() => a.controller.status.connectedPeers.length && b.controller.status.connectedPeers.length, 'both tabs linked the remote device');
    assert.deepEqual(a.controller.status.connectedPeers, [REMOTE]);
    assert.deepEqual(b.controller.status.connectedPeers, [REMOTE]);
    // Two connections of one device: two discovery watches, two listeners, two advertisements.
    assert.equal(new Set(host.watches.map(w => w.instance)).size, 2);
    assert.equal(new Set(host.listeners.map(l => l.instance)).size, 2);
    await until(() => [...host.directory.values()].filter(ad => ad.peerId === DEVICE).length === 2, 'both tabs advertised');
    // Each tab invited the remote connection as itself, and neither dialed its sibling.
    const from = new Set(host.invites.map(invite => invite.from));
    assert.equal(from.size, 2);
    assert.ok(host.invites.every(invite => invite.to === `${REMOTE}/remote-tab`), 'no tab dials a connection of its own device');

    await a.close();
    await tick(100);
    assert.deepEqual(b.controller.status.connectedPeers, [REMOTE], 'the other tab stays linked');
    assert.equal(b.controller.status.phase, 'connected');
  } finally {
    await a.close(); await b.close();
  }
});

test('the overlay counts connections, spreads one device\'s tabs over the ring and never picks a connection of its own device', () => {
  const session = { ...noFacts, identity: { publicKey: DEVICE }, isReader: () => true, onChange: () => () => {} };
  const peers = [];
  for (let d = 0; d < 6; d++) for (let t = 0; t < 3; t++) peers.push({ identity: String(d + 2).padStart(2, '0').repeat(1952), instance: `tab-${d}-${t}-xxxx` });
  peers.push({ identity: DEVICE, instance: 'sibling-tab-1' }, { identity: DEVICE, instance: 'sibling-tab-2' });
  const wanted = neighboursOf(session, peers, { instance: 'this-tab-0000' });
  assert.ok(wanted.size > 0, 'a peer links neighbours');
  assert.ok(wanted.size <= 2 * OVERLAY_LIMITS.fanout + 3, `bounded degree, got ${wanted.size}`);
  assert.ok([...wanted].every(key => !key.startsWith(`${DEVICE}/`)), 'never a sibling tab');
});
