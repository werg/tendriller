// Many participants online on one page: jittered backoff, the peer overlay, bounded and
// refusal-aware dialing, and the admission leader ranking.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { FactIdSet } from '@chronolog/peer-session/mirror';
import { jitteredBackoff, SYNC_BACKOFF } from '../../session/sync-scheduler.mjs';
import { OVERLAY_LIMITS, overlayDiameter, overlayDistances, wantedNeighbours, onlineConnectionsOf, onlinePeersOf, setOnlinePeers } from '../../session/overlay.mjs';
import { ADMISSION_STANDBY_MS, admissionRank } from '../../session/admission.mjs';
import { participateApplication } from '../../session/participation.mjs';
import { schedulerOf } from '../../session/sync-scheduler.mjs';
import { skewClock } from './helpers/manual-clock.mjs';
import { memorySyncEndpoint } from './helpers/sync-endpoint.mjs';

const key = i => createHash('sha256').update(`peer-${i}`).digest('hex').repeat(61);
const keys = n => Array.from({ length: n }, (_, i) => key(i));

test('jittered backoff doubles to its cap, never undercuts Retry-After, and only stretches by the jitter share', () => {
  assert.equal(jitteredBackoff(1, { random: () => 0 }), 1000);
  assert.equal(jitteredBackoff(2, { random: () => 0 }), 2000);
  assert.equal(jitteredBackoff(3, { random: () => 0 }), 4000);
  assert.equal(jitteredBackoff(20, { random: () => 0 }), SYNC_BACKOFF.maxMs);
  assert.equal(jitteredBackoff(10, { random: () => 0, maxMs: 30_000 }), 30_000);
  assert.equal(jitteredBackoff(1, { random: () => 1 }), 1250);
  assert.equal(jitteredBackoff(1, { random: () => 1, jitter: 0 }), 1000);
  // Retry-After is a floor (capped at the scheduler's bound), and jitter stretches it too.
  assert.equal(jitteredBackoff(1, { retryAfterMs: 5000, random: () => 0 }), 5000);
  assert.equal(jitteredBackoff(1, { retryAfterMs: 5000, random: () => 0.5 }), 5625);
  assert.equal(jitteredBackoff(1, { retryAfterMs: 10_000_000, random: () => 0 }), SYNC_BACKOFF.maxRetryAfterMs);
  // A broken random source never shortens the delay.
  assert.equal(jitteredBackoff(2, { random: () => NaN }), 2000);
  assert.equal(jitteredBackoff(2, { random: () => -3 }), 2000);
  // Many devices refused at once spread over the jitter window instead of returning together.
  const delays = new Set(Array.from({ length: 200 }, () => jitteredBackoff(3)));
  assert.ok(delays.size > 50, `expected spread retries, got ${delays.size} distinct delays`);
  for (const delay of delays) assert.ok(delay >= 4000 && delay <= 5000, `delay ${delay} within [4000, 5000]`);
});

test('the overlay is a full mesh while small, then a connected bounded-degree ring with chords', () => {
  for (const n of [2, 5, 9]) {
    const ids = keys(n);
    for (const id of ids) assert.equal(wantedNeighbours(id, ids).size, n - 1, `full mesh at ${n}`);
  }
  for (const n of [10, 20, 30, 50, 100, 256]) {
    const ids = keys(n);
    const distances = overlayDistances(n);
    assert.equal(distances[0], 1);
    assert.ok(distances.length <= OVERLAY_LIMITS.fanout && distances.at(-1) <= Math.floor(n / 2));
    for (const id of ids) {
      const wanted = wantedNeighbours(id, ids);
      assert.ok(wanted.size <= 2 * OVERLAY_LIMITS.fanout && wanted.size >= 2, `degree ${wanted.size} at ${n}`);
      assert.ok(!wanted.has(id));
      // Symmetric: both ends of a link want it, so the lower identity's dial is expected.
      for (const other of wanted) assert.ok(wantedNeighbours(other, ids).has(id), 'neighbour relation is symmetric');
    }
    const diameter = overlayDiameter(ids);
    assert.ok(Number.isFinite(diameter), `connected at ${n}`);
    assert.ok(diameter <= 6, `diameter ${diameter} at ${n}`);
  }
  // The same set gives the same neighbours whether or not it lists self, in any order.
  const ids = keys(40), self = ids[7];
  assert.deepEqual([...wantedNeighbours(self, ids.filter(id => id !== self).reverse())].sort(), [...wantedNeighbours(self, ids)].sort());
});

test('presence records the last directory per session: connections, and identities counted once', () => {
  const session = {};
  assert.equal(onlinePeersOf(session), null);
  setOnlinePeers(session, [{ identity: 'a', instance: 'tab-1' }, { identity: 'b', instance: 'tab-1' }, { identity: 'a', instance: 'tab-2' }]);
  assert.deepEqual(onlinePeersOf(session), ['a', 'b']);
  assert.equal(onlineConnectionsOf(session).length, 3);
});

test('admission ranking names exactly one first admitter per arrival, the same on every member', async () => {
  const admins = keys(12);
  const leaders = new Map();
  for (let a = 0; a < 40; a++) {
    const arriving = key(`arrival-${a}`);
    const ranks = await Promise.all(admins.map(self => admissionRank(arriving, self, admins)));
    assert.deepEqual([...ranks].sort((x, y) => x - y), admins.map((_, i) => i), 'ranks are a permutation');
    const leader = admins[ranks.indexOf(0)];
    leaders.set(leader, (leaders.get(leader) ?? 0) + 1);
    // The order does not depend on which subset a member happens to list (self included or not).
    assert.equal(await admissionRank(arriving, admins[3], admins.filter(id => id !== admins[3])), ranks[3]);
  }
  assert.ok(leaders.size >= 6, `arrivals spread over several first admitters (${leaders.size})`);
  // Alone (an agent-only page), or with no presence known, a member admits at once.
  assert.equal(await admissionRank(key('x'), admins[0], []), 0);
  // The arriving device is never a candidate.
  const arriving = key('self-arrival');
  assert.equal(await admissionRank(arriving, admins[0], [arriving]), 0);
  assert.ok(ADMISSION_STANDBY_MS >= 100 && ADMISSION_STANDBY_MS <= 1000);
});

// --- participation dialing against a stub host ---
const noFacts = {
  // Every participant writes this public log: all are peers (`readiness.role`), none a viewer.
  genesis: { privateLog: false }, isWriter: () => true, onFacts: () => () => {}, factIds: () => new FactIdSet(),
  exportFactsById: () => ({ publicOps: [], encryptedEnvelopes: [], evidence: [] }), missingCasDependencies: () => [], async mergeFacts() {}, isBlockedAuthor: () => false, member: () => null, snapshotCoveredFactIds: () => new FactIdSet(), snapshotCoveredFactIds: () => [], coveredFactIds: () => new Set(),
};
const idle = signal => ({
  ready: Promise.resolve(), closed: Promise.resolve({ code: 1000, reason: '' }),
  async *[Symbol.asyncIterator]() { if (!signal?.aborted) await new Promise(resolve => signal?.addEventListener('abort', resolve, { once: true })); },
  close() {},
});

function stubPage({ remotes, invite, clock, onDiscover }) {
  const selfKey = '00'.repeat(1952); // the lowest identity: it dials every neighbour itself
  const sessionAbort = new AbortController();
  const peers = {
    syncEndpoint: memorySyncEndpoint().endpoint,
    async discover() {
      onDiscover?.();
      return { peers: remotes.map(peerId => ({ advertisement: { version: 1, peerId, instance: `tab-${peerId.slice(0, 8)}`, storageId: `store-${peerId.slice(0, 8)}`, routes: [{ kind: 'invitation', peerId, instance: `tab-${peerId.slice(0, 8)}` }] } })) };
    },
    async advertise() { return { ok: true }; },
    async withdraw() { return { ok: true }; },
    watchDiscovery(_id, { signal }) {
      const watch = idle(signal);
      return { ...watch, notifications: { async *[Symbol.asyncIterator]() { yield { type: 'ready' }; for await (const _ of watch); } } };
    },
    listenInvitations(_id, { signal }) { const watch = idle(signal); return { ...watch, invitations: watch }; },
    invite,
    rendezvous() { return { ready: new Promise(() => {}), close() {} }; },
    relay() { throw new Error('unused'); },
  };
  const session = {
    ...noFacts,
    identity: { publicKey: selfKey },
    device: { storageId: 'self-store', identity: { publicKey: selfKey } },
    signal: sessionAbort.signal,
    isReader: id => remotes.includes(id),
    onChange: () => () => {},
    async connectPeer() { throw new Error('unused'); },
  };
  if (clock) schedulerOf(session, { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, visible: true });
  const controller = participateApplication(session, { peers, passiveDialDelayMs: 0, directTimeoutMs: 500, async openDirectConnection() { throw new Error('unused'); } });
  return { selfKey, session, controller, stop: async () => { await controller.close(); sessionAbort.abort(); } };
}

test('with 30 online, a device dials only its overlay neighbours, at most three at a time', async () => {
  const remotes = keys(29);
  let inFlight = 0, maxInFlight = 0;
  const invited = [];
  const page = stubPage({ remotes, async invite(peerId) {
    invited.push(peerId); inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise(resolve => setTimeout(resolve, 40));
    inFlight--;
    throw Object.assign(Error('Invitation delivery failed'), { status: 503, code: 'peer_connection_unavailable' });
  } });
  try {
    const wanted = wantedNeighbours(page.selfKey, remotes);
    const deadline = Date.now() + 3000;
    while (invited.length < wanted.size && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(new Set(invited).size, wanted.size, `dialed ${new Set(invited).size} of ${wanted.size} neighbours`);
    for (const peerId of invited) assert.ok(wanted.has(peerId), 'only overlay neighbours are dialed');
    assert.ok(maxInFlight <= OVERLAY_LIMITS.dials, `at most ${OVERLAY_LIMITS.dials} dials in flight (saw ${maxInFlight})`);
    assert.deepEqual(onlinePeersOf(page.session), remotes);
  } finally { await page.stop(); }
});

test('a dial the host refuses with 429 holds every queued dial for its Retry-After', async () => {
  const remotes = keys(20);
  const attempts = [];
  const page = stubPage({ remotes, async invite() {
    attempts.push(Date.now());
    throw Object.assign(Error('The peer has bounded pending invitation work'), { status: 429, code: 'peer_invitation_busy', retryAfterMs: 1500 });
  } });
  try {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !(attempts.length > OVERLAY_LIMITS.dials && attempts.at(-1) - attempts[0] > 1000)) await new Promise(resolve => setTimeout(resolve, 20));
    const first = attempts[0];
    const firstWave = attempts.filter(at => at - first < 1000);
    assert.ok(firstWave.length <= OVERLAY_LIMITS.dials, `the first wave is one bounded batch (${firstWave.length})`);
    const later = attempts.filter(at => at - first >= 1000);
    assert.ok(later.length > 0, 'dials resume after the hold');
    assert.ok(later[0] - first >= 1500, `the next dial waited for Retry-After (gap ${later[0] - first} ms)`);
  } finally { await page.stop(); }
});

test('an invite answered peer_unavailable drops the hint, then re-reads the directory after its backoff and dials again', async () => {
  const remotes = keys(1);
  const clock = skewClock();
  let invites = 0, reads = 0;
  const page = stubPage({ remotes, clock, onDiscover: () => { reads++; }, async invite() {
    invites++;
    throw Object.assign(Error('The peer is not listening for invitations'), { status: 404, code: 'peer_unavailable' });
  } });
  try {
    const deadline = Date.now() + 3000;
    while (invites < 1 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    // Boot reads the directory more than once (start, discovery ready); each read may dial once.
    await new Promise(resolve => setTimeout(resolve, 500));
    const invitesBefore = invites, readsBefore = reads;
    assert.ok(invitesBefore <= readsBefore, `only directory reads redial (${invitesBefore} invites, ${readsBefore} reads)`);
    // The stale hint is not retried by itself (the peer may have left) ...
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(invites, invitesBefore);
    // ... but its listener may only have reconnected without a directory change: one re-read
    // per peer, 15 s doubling per stale answer (stretched by at most 25%), then a
    // still-advertised peer is dialed.
    await clock.jump(1.25 * 15_000 * 2 ** (invitesBefore - 1) + 1000);
    const again = Date.now() + 3000;
    while (invites <= invitesBefore && Date.now() < again) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(reads > readsBefore, 'the directory was read again');
    assert.ok(invites > invitesBefore, 'the re-read hint was dialed again');
  } finally { await page.stop(); }
});

test('a directory read after a stale hint cancels its pending re-read: a settled page makes no late discovery request', async () => {
  const remotes = keys(1);
  const clock = skewClock();
  let invites = 0, reads = 0;
  const page = stubPage({ remotes, clock, onDiscover: () => { reads++; }, invite() {
    invites++;
    // The first dial meets a listener that is reconnecting; the next one is in flight for good
    // (it neither links nor fails), so only the stale hint could cause another request.
    if (invites === 1) return Promise.reject(Object.assign(Error('The peer is not listening for invitations'), { status: 404, code: 'peer_unavailable' }));
    return new Promise(() => {});
  } });
  try {
    const deadline = Date.now() + 3000;
    while (invites < 1 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    await new Promise(resolve => setTimeout(resolve, 500));
    // A later read (a notification, a resume) re-decides the peer and dials it again.
    await page.controller.resume();
    const redial = Date.now() + 3000;
    while (invites < 2 && Date.now() < redial) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(invites, 2, 'the re-read peer was dialed again');
    await new Promise(resolve => setTimeout(resolve, 200));
    const readsBefore = reads;
    // Past the stale hint's 15 s backoff (+25% jitter): its re-read was cancelled by the later read.
    await clock.jump(19_000);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(reads, readsBefore, 'no stale-hint directory read after a later read');
  } finally { await page.stop(); }
});
