import assert from 'node:assert/strict';
import test from 'node:test';
import { FactIdSet } from '@chronolog/peer-session/mirror';
import { participateApplication } from '../../session/participation.mjs';
import { schedulerOf } from '../../session/sync-scheduler.mjs';
import { manualClock } from './helpers/manual-clock.mjs';
import { memorySyncEndpoint } from './helpers/sync-endpoint.mjs';

// The `connectHttpSync` surface of a stub session that holds no facts.
const noFacts = {
  // Every participant writes this public log: all are peers (`readiness.role`), none a viewer.
  genesis: { privateLog: false }, isWriter: () => true, onFacts: () => () => {}, factIds: () => new FactIdSet(),
  exportFactsById: () => ({ publicOps: [], encryptedEnvelopes: [], evidence: [] }), missingCasDependencies: () => [], async mergeFacts() {}, isBlockedAuthor: () => false, member: () => null, snapshotCoveredFactIds: () => new FactIdSet(), snapshotCoveredFactIds: () => [], coveredFactIds: () => new Set(),
};

function makeStubController({ stableLinkMs, dropAfterMs }) {
  const selfKey = '11'.repeat(1952);
  const remoteKey = '22'.repeat(1952);
  const sessionAbort = new AbortController();
  const attempts = [];
  const peers = {
    syncEndpoint: memorySyncEndpoint().endpoint,
    async discover() {
      return { peers: [{ advertisement: { version: 1, peerId: remoteKey, instance: 'remote-tab', storageId: 'remote-store', routes: [{ kind: 'invitation', peerId: remoteKey, instance: 'remote-tab' }] } }] };
    },
    async advertise() { return { ok: true }; },
    async withdraw() { return { ok: true }; },
    watchDiscovery(_id, { signal }) {
      const ready = Promise.resolve();
      return {
        ready,
        closed: Promise.resolve({ code: 1000, reason: '' }),
        notifications: {
          async *[Symbol.asyncIterator]() {
            yield { type: 'ready' };
            if (!signal?.aborted) {
              await new Promise(resolve => signal?.addEventListener('abort', resolve, { once: true }));
            }
          },
        },
        close() {},
      };
    },
    listenInvitations(_id, { signal }) {
      return {
        ready: Promise.resolve(),
        closed: Promise.resolve({ code: 1000, reason: '' }),
        invitations: {
          async *[Symbol.asyncIterator]() {
            if (!signal?.aborted) {
              await new Promise(resolve => signal?.addEventListener('abort', resolve, { once: true }));
            }
          },
        },
        close() {},
      };
    },
    async invite() { return { invited: remoteKey, channel: 'ch' }; },
    rendezvous() {
      return {
        ready: Promise.resolve({ role: 'offerer', session: 'sess-1' }),
        close() {},
      };
    },
    relay() { throw new Error('unused'); },
  };
  const session = {
    ...noFacts,
    identity: { publicKey: selfKey },
    device: { storageId: 'self-store', identity: { publicKey: selfKey } },
    signal: sessionAbort.signal,
    isReader: key => key === remoteKey,
    onChange: () => () => {},
    async connectPeer({ connection }) {
      attempts.push(Date.now());
      const linkAbort = new AbortController();
      const timer = setTimeout(() => linkAbort.abort(new Error('FLAPPED')), dropAfterMs);
      timer.unref?.();
      return {
        signal: linkAbort.signal,
        async close() { clearTimeout(timer); linkAbort.abort(); await connection.close(); },
      };
    },
  };
  const controller = participateApplication(session, {
    peers,
    stableLinkMs,
    passiveDialDelayMs: 0,
    directTimeoutMs: 500,
    async openDirectConnection() {
      return {
        async close() {},
        send() {},
      };
    },
  });
  return { controller, attempts, stop: async () => { await controller.close(); sessionAbort.abort(); } };
}

test('flapping short-lived peer links do not reset reconnect retryCount and back off exponentially', async () => {
  // Override setTimeout? No — test the real delay delta: with retryCount NOT reset on a 50ms link,
  // attempt 1 -> drop (+50ms) -> retry #1 after 1000ms -> drop (+50ms) -> retry #2 after 2000ms!
  // Let's verify gap2 > gap1 (around 2000ms vs 1000ms).
  const { attempts, stop } = makeStubController({ stableLinkMs: 5000, dropAfterMs: 30 });
  try {
    const deadline = Date.now() + 4500;
    while (attempts.length < 3 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(attempts.length, 3, `expected 3 attempts within 4.5s, got ${attempts.length}`);
    const gap1 = attempts[1] - attempts[0];
    const gap2 = attempts[2] - attempts[1];
    assert.ok(gap1 >= 900 && gap1 < 1600, `expected first retry gap ~1030ms, got ${gap1}ms`);
    assert.ok(gap2 >= 1800, `expected second retry gap to back off to ~2030ms instead of resetting, got ${gap2}ms`);
  } finally {
    await stop();
  }
});

test('a peer link that stays healthy for stableLinkMs resets reconnect retryCount', async () => {
  const { attempts, stop } = makeStubController({ stableLinkMs: 20, dropAfterMs: 80 });
  try {
    const deadline = Date.now() + 3000;
    while (attempts.length < 3 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(attempts.length, 3, `expected 3 attempts within 3s, got ${attempts.length}`);
    const gap1 = attempts[1] - attempts[0];
    const gap2 = attempts[2] - attempts[1];
    assert.ok(gap1 >= 950 && gap1 < 1600, `expected first retry gap ~1080ms, got ${gap1}ms`);
    assert.ok(gap2 >= 950 && gap2 < 1600, `expected second retry gap to stay ~1080ms after stable reset, got ${gap2}ms`);
  } finally {
    await stop();
  }
});

test('a failed connection attempt still schedules a peer retry after clearing opening state', async () => {
  const selfKey = '11'.repeat(1952);
  const remoteKey = '22'.repeat(1952);
  const sessionAbort = new AbortController();
  let dialCount = 0;
  const peers = {
    syncEndpoint: memorySyncEndpoint().endpoint,
    async discover() {
      return { peers: [{ advertisement: { version: 1, peerId: remoteKey, instance: 'remote-tab', storageId: 'remote-store', routes: [{ kind: 'invitation', peerId: remoteKey, instance: 'remote-tab' }] } }] };
    },
    async advertise() { return { ok: true }; },
    async withdraw() { return { ok: true }; },
    watchDiscovery(_id, { signal }) {
      return {
        ready: Promise.resolve(),
        closed: Promise.resolve({ code: 1000, reason: '' }),
        notifications: {
          async *[Symbol.asyncIterator]() {
            yield { type: 'ready' };
            if (!signal?.aborted) await new Promise(resolve => signal?.addEventListener('abort', resolve, { once: true }));
          },
        },
        close() {},
      };
    },
    listenInvitations(_id, { signal }) {
      return {
        ready: Promise.resolve(),
        closed: Promise.resolve({ code: 1000, reason: '' }),
        invitations: {
          async *[Symbol.asyncIterator]() {
            if (!signal?.aborted) await new Promise(resolve => signal?.addEventListener('abort', resolve, { once: true }));
          },
        },
        close() {},
      };
    },
    async invite() { return { invited: remoteKey, channel: 'ch' }; },
    rendezvous() { return { ready: Promise.resolve({ role: 'offerer', session: 'sess-1' }), close() {} }; },
    relay() { throw new Error('relay_rate_limited'); },
  };
  const session = {
    ...noFacts,
    identity: { publicKey: selfKey },
    device: { storageId: 'self-store', identity: { publicKey: selfKey } },
    signal: sessionAbort.signal,
    isReader: key => key === remoteKey,
    onChange: () => () => {},
    async connectPeer({ connection }) {
      const linkAbort = new AbortController();
      return { signal: linkAbort.signal, async close() { linkAbort.abort(); await connection.close(); } };
    },
  };
  const controller = participateApplication(session, {
    peers,
    passiveDialDelayMs: 0,
    directTimeoutMs: 200,
    async openDirectConnection() {
      dialCount++;
      if (dialCount === 1) throw new Error('TRANSIENT_DIAL_FAILURE');
      return { async close() {}, send() {} };
    },
  });
  try {
    const deadline = Date.now() + 3000;
    while (controller.status.connectedPeers.length === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(dialCount >= 2, `expected retry after failed dial, saw ${dialCount} attempt(s)`);
    assert.deepEqual(controller.status.connectedPeers, [remoteKey]);
  } finally {
    await controller.close();
    sessionAbort.abort();
  }
});

test('a host sync refused with 429 waits for the host Retry-After before the next round', async () => {
  // The session's scheduler runs on a manual clock: rounds happen only when the test advances it,
  // so the Retry-After gap is exact whatever the machine's load.
  const selfKey = '11'.repeat(1952);
  const sessionAbort = new AbortController();
  const c = manualClock(Date.now());
  const rounds = [];
  const base = memorySyncEndpoint().endpoint;
  const idle = signal => ({
    ready: Promise.resolve(),
    closed: Promise.resolve({ code: 1000, reason: '' }),
    async *[Symbol.asyncIterator]() { if (!signal?.aborted) await new Promise(resolve => signal?.addEventListener('abort', resolve, { once: true })); },
    close() {},
  });
  const peers = {
    syncEndpoint: Object.freeze({ baseUrl: base.baseUrl, fetch: async () => {
      rounds.push(c.now());
      return new Response('{"error":{"code":"page_rate_limited"}}', { status: 429, headers: { 'Retry-After': '3' } });
    } }),
    async discover() { return { peers: [] }; },
    async advertise() { return { ok: true }; },
    async withdraw() { return { ok: true }; },
    watchDiscovery(_id, { signal }) { const watch = idle(signal); return { ...watch, notifications: watch }; },
    listenInvitations(_id, { signal }) { const watch = idle(signal); return { ...watch, invitations: watch }; },
    async invite() { throw new Error('unused'); },
    rendezvous() { throw new Error('unused'); },
    relay() { throw new Error('unused'); },
  };
  const session = {
    ...noFacts,
    identity: { publicKey: selfKey },
    device: { storageId: 'self-store', identity: { publicKey: selfKey } },
    signal: sessionAbort.signal,
    isReader: () => false,
    onChange: () => () => {},
    async connectPeer() { throw new Error('unused'); },
  };
  schedulerOf(session, { now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, visible: true });
  const controller = participateApplication(session, { peers, passiveDialDelayMs: 0, async openDirectConnection() { throw new Error('unused'); } });
  try {
    const t0 = c.now();
    await c.advance(0);
    for (let i = 0; i < 50 && !rounds.length; i++) await c.advance(0);
    assert.ok(rounds.length >= 1, 'the first round ran');
    const first = rounds.length;
    assert.ok(rounds.every(at => at === t0), 'the first round ran at once');
    await c.advance(2_999);
    assert.equal(rounds.length, first, 'no round before Retry-After: 3 ran out');
    await c.advance(1_000);
    assert.ok(rounds.length > first, 'the round is retried once Retry-After passed');
    assert.ok(rounds.slice(first).every(at => at - t0 >= 3_000), `retries waited for Retry-After (${rounds.map(at => at - t0)})`);
  } finally {
    await controller.close();
    sessionAbort.abort();
  }
});

test('a tab asks participation to link its call members through the participation.preferPeers owner extension', async () => {
  const selfKey = '11'.repeat(1952), bob = '22'.repeat(1952);
  const sessionAbort = new AbortController();
  const idle = signal => ({
    ready: Promise.resolve(), closed: Promise.resolve({ code: 1000, reason: '' }),
    async *[Symbol.asyncIterator]() { if (!signal?.aborted) await new Promise(resolve => signal?.addEventListener('abort', resolve, { once: true })); },
    close() {},
  });
  const peers = {
    syncEndpoint: Object.freeze({ baseUrl: 'https://host.test/_tendril', fetch: async () => new Response('{}', { status: 503 }) }),
    async discover() { return { peers: [] }; }, async advertise() { return { ok: true }; }, async withdraw() { return { ok: true }; },
    watchDiscovery(_id, { signal }) { const watch = idle(signal); return { ...watch, notifications: watch }; },
    listenInvitations(_id, { signal }) { const watch = idle(signal); return { ...watch, invitations: watch }; },
    async invite() { throw new Error('unused'); }, rendezvous() { throw new Error('unused'); }, relay() { throw new Error('unused'); },
  };
  const session = {
    ...noFacts, identity: { publicKey: selfKey }, device: { storageId: 'self-store', identity: { publicKey: selfKey } },
    signal: sessionAbort.signal, isReader: () => false, onChange: () => () => {}, async connectPeer() { throw new Error('unused'); },
  };
  const controller = participateApplication(session, { peers, passiveDialDelayMs: 0, async openDirectConnection() { throw new Error('unused'); } });
  try {
    // Its own key and anything that is not a public key are left out.
    assert.deepEqual(await controller.extensions.call('participation.preferPeers', [[bob, selfKey, 'ab'.repeat(32), 'not-a-key']]), { preferred: [bob] });
    assert.deepEqual(await controller.extensions.call('participation.preferPeers', [[]]), { preferred: [] });
    await assert.rejects(controller.extensions.call('participation.unknown', []), { code: 'EXTENSION_UNKNOWN' });
  } finally {
    await controller.close();
    sessionAbort.abort();
  }
});

// Chaos network seed 5 (not-stuck-connecting at heal): the passive side (higher key) of a pair is
// answering the other side's invitation when that connection fails mid-handshake. The invitation
// cancelled its own passive fallback dial, an answered invitation used to be the other side's to
// retry, and the directory did not change, so nothing dialed again: 0 links until a reload.
test('a failed answer to an invitation is retried by this device until it links (no reload)', async () => {
  const selfKey = '33'.repeat(1952);
  const remoteKey = '22'.repeat(1952);
  const sessionAbort = new AbortController();
  let attempts = 0, invited = 0;
  const peers = {
    syncEndpoint: memorySyncEndpoint().endpoint,
    async discover() {
      return { peers: [{ advertisement: { version: 1, peerId: remoteKey, instance: 'remote-tab', storageId: 'remote-store', routes: [{ kind: 'invitation', peerId: remoteKey, instance: 'remote-tab' }] } }] };
    },
    async advertise() { return { ok: true }; },
    async withdraw() { return { ok: true }; },
    watchDiscovery(_id, { signal }) {
      return {
        ready: Promise.resolve(),
        closed: Promise.resolve({ code: 1000, reason: '' }),
        notifications: {
          async *[Symbol.asyncIterator]() {
            yield { type: 'ready' };
            if (!signal?.aborted) await new Promise(resolve => signal?.addEventListener('abort', resolve, { once: true }));
          },
        },
        close() {},
      };
    },
    listenInvitations(_id, { signal }) {
      return {
        ready: Promise.resolve(),
        closed: Promise.resolve({ code: 1000, reason: '' }),
        invitations: {
          async *[Symbol.asyncIterator]() {
            // One invitation, before the passive fallback (300 ms) fires; then the other side
            // backs off and sends none.
            if (invited++ === 0) { await new Promise(resolve => setTimeout(resolve, 50)); yield { channel: 'join:first', requesterPeerId: remoteKey, requesterInstance: 'remote-tab' }; }
            if (!signal?.aborted) await new Promise(resolve => signal?.addEventListener('abort', resolve, { once: true }));
          },
        },
        close() {},
      };
    },
    async invite() { return { invited: remoteKey, channel: 'ch' }; },
    rendezvous() { return { ready: Promise.resolve({ role: 'offerer', session: 'sess-1' }), close() {} }; },
    relay() { throw new Error('unused'); },
  };
  const session = {
    ...noFacts,
    identity: { publicKey: selfKey },
    device: { storageId: 'self-store', identity: { publicKey: selfKey } },
    signal: sessionAbort.signal,
    isReader: key => key === remoteKey,
    onChange: () => () => {},
    async connectPeer({ connection }) {
      // The answer to the invitation fails mid-handshake; later connections succeed.
      if (attempts++ === 0) throw Object.assign(new Error('Peer message connection closed'), { code: 'PEER_MESSAGE_CONNECTION_CLOSED' });
      const linkAbort = new AbortController();
      return { signal: linkAbort.signal, async close() { linkAbort.abort(); await connection.close(); } };
    },
  };
  const controller = participateApplication(session, {
    peers,
    passiveDialDelayMs: 300,
    directTimeoutMs: 200,
    async openDirectConnection() { return { async close() {}, send() {} }; },
  });
  try {
    const deadline = Date.now() + 6_000;
    while (controller.status.connectedPeers.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(attempts >= 2, `expected this device to retry after its failed answer, saw ${attempts} attempt(s)`);
    assert.deepEqual(controller.status.connectedPeers, [remoteKey]);
  } finally {
    await controller.close();
    sessionAbort.abort();
  }
});

// A leader with 0 links while the directory lists a wanted neighbour must notice: it re-reads the
// directory and pings its discovery and invitation sockets (a half-open invitation socket the host
// already dropped is how the other side's invitations stop arriving), with no reload.
test('an isolated peer (0 links, a wanted neighbour listed) probes its sockets and re-reads the directory', async () => {
  const selfKey = '11'.repeat(1952);
  const remoteKey = '22'.repeat(1952);
  const sessionAbort = new AbortController();
  let probes = 0, reads = 0;
  const peers = {
    syncEndpoint: memorySyncEndpoint().endpoint,
    async discover() {
      reads++;
      return { peers: [{ advertisement: { version: 1, peerId: remoteKey, instance: 'remote-tab', storageId: 'remote-store', routes: [{ kind: 'invitation', peerId: remoteKey, instance: 'remote-tab' }] } }] };
    },
    async advertise() { return { ok: true }; },
    async withdraw() { return { ok: true }; },
    watchDiscovery(_id, { signal }) {
      return {
        ready: Promise.resolve(), closed: Promise.resolve({ code: 1000, reason: '' }), probe() { probes++; },
        notifications: { async *[Symbol.asyncIterator]() {
          yield { type: 'ready' };
          if (!signal?.aborted) await new Promise(resolve => signal?.addEventListener('abort', resolve, { once: true }));
        } },
        close() {},
      };
    },
    listenInvitations(_id, { signal }) {
      return {
        ready: Promise.resolve(), closed: Promise.resolve({ code: 1000, reason: '' }), probe() { probes++; },
        invitations: { async *[Symbol.asyncIterator]() {
          if (!signal?.aborted) await new Promise(resolve => signal?.addEventListener('abort', resolve, { once: true }));
        } },
        close() {},
      };
    },
    async invite() { return { invited: remoteKey, channel: 'ch' }; },
    rendezvous() { return { ready: Promise.resolve({ role: 'offerer', session: 'sess-1' }), close() {} }; },
    relay() { throw new Error('unused'); },
  };
  const session = {
    ...noFacts,
    identity: { publicKey: selfKey },
    device: { storageId: 'self-store', identity: { publicKey: selfKey } },
    signal: sessionAbort.signal,
    isReader: key => key === remoteKey,
    onChange: () => () => {},
    // Every dial fails: the peer stays isolated.
    async connectPeer() { throw Object.assign(new Error('Peer unavailable'), { code: 'peer_unavailable_x' }); },
  };
  const controller = participateApplication(session, {
    peers, passiveDialDelayMs: 0, directTimeoutMs: 200,
    async openDirectConnection() { return { async close() {}, send() {} }; },
  });
  try {
    const deadline = Date.now() + 9_000;
    while (probes < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(probes >= 2, `expected the isolated peer to ping its discovery and invitation sockets, saw ${probes}`);
    assert.ok(reads >= 2, `expected the isolated peer to re-read the directory, saw ${reads}`);
  } finally {
    await controller.close();
    sessionAbort.abort();
  }
});

test('ready discovery watch retries a failed invitation immediately without losing its diagnostic', { timeout: 5000 }, async () => {
  const identity = { publicKey: '11'.repeat(1952) }, sessionAbort = new AbortController();
  const reconnect = Promise.withResolvers(), firstAdvertisement = Promise.withResolvers();
  let invitations = 0, adverts = 0;
  const waitForAbort = signal => signal.aborted ? Promise.resolve() :
    new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  const peers = {
    syncEndpoint: memorySyncEndpoint().endpoint,
    async discover() { return { peers: [] }; },
    async advertise() { adverts++; firstAdvertisement.resolve(); },
    async withdraw() {},
    watchDiscovery(_id, { signal }) {
      return {
        ready: Promise.resolve(), close() {},
        notifications: { async *[Symbol.asyncIterator]() {
          await Promise.race([reconnect.promise, waitForAbort(signal)]);
          if (!signal.aborted) { yield { type: 'ready' }; await waitForAbort(signal); }
        } },
      };
    },
    listenInvitations(_id, { signal }) {
      const first = ++invitations === 1;
      return {
        ready: first ? Promise.reject(Object.assign(Error('socket failure'), {
          code: 'invitation_failed', cause: Object.assign(Error('redacted underlying message'), { code: 'socket_reset' }),
        })) : Promise.resolve(),
        close() {},
        invitations: { async *[Symbol.asyncIterator]() { await waitForAbort(signal); } },
      };
    },
    async invite() { assert.fail('Unexpected dial'); },
    rendezvous() { assert.fail('Unexpected rendezvous'); },
    relay() { assert.fail('Unexpected relay'); },
  };
  const controller = participateApplication({
    ...noFacts, identity, device: { identity, storageId: 'self-store' }, signal: sessionAbort.signal,
    isReader: () => true, onChange: () => () => {},
    async connectPeer() { assert.fail('Unexpected authenticated link'); },
  }, { peers, async openDirectConnection() { assert.fail('Unexpected direct link'); } });
  try {
    const fault = Promise.withResolvers();
    const off = controller.onStatus(status => {
      const current = status.faults.find(item => item.stage === 'invitations');
      if (current) fault.resolve(current);
    });
    try {
      const failure = await fault.promise;
      assert.equal(failure.code, 'discovery:invitation_failed');
      assert.equal(failure.cause, 'socket_reset');
      assert.equal(failure.count, 1);
      assert.ok(failure.retryInMs >= 1000);
      assert.ok(Number.isFinite(Date.parse(failure.firstAt)));
      // An ordinary directory read must not erase the invitation failure.
      await controller.resume();
      assert.equal(controller.status.error, 'discovery:invitation_failed');
      assert.equal(invitations, 1);
      reconnect.resolve();
      const withinLocalBackoff = AbortSignal.timeout(700);
      await Promise.race([firstAdvertisement.promise, waitForAbort(withinLocalBackoff)]);
      assert.equal(invitations, 2, 'ready discovery watch interrupts the local invitation backoff');
      assert.ok(adverts > 0, 'the new invitation listener triggers a fresh advertisement');
      assert.equal(controller.status.faults.some(item => item.stage === 'invitations'), false);
    } finally { off(); }
  } finally { await controller.close(); sessionAbort.abort(); }
});

test('a newer advertising Retry-After replaces a pending local retry and holds change-triggered sends', async () => {
  const identity = { publicKey: '11'.repeat(1952) }, sessionAbort = new AbortController();
  const c = manualClock(Date.now()), t0 = c.now();
  const attempts = [];
  let change;
  const idle = signal => ({
    ready: Promise.resolve(), close() {},
    async *[Symbol.asyncIterator]() {
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    },
  });
  const peers = {
    syncEndpoint: memorySyncEndpoint().endpoint,
    async discover() { return { peers: [] }; },
    async advertise() {
      attempts.push(c.now() - t0);
      if (attempts.length === 1) throw Object.assign(Error('refresh the discovery watch'), { code: 'peer_discovery_watch_required' });
      if (attempts.length === 2) throw Object.assign(Error('rate limited'), { code: 'page_rate_limited', status: 429, retryAfterMs: 8_000 });
      return { ok: true };
    },
    async withdraw() {},
    watchDiscovery(_id, { signal }) { const watch = idle(signal); return { ...watch, notifications: watch }; },
    listenInvitations(_id, { signal }) { const watch = idle(signal); return { ...watch, invitations: watch }; },
    async invite() { assert.fail('Unexpected dial'); },
    rendezvous() { assert.fail('Unexpected rendezvous'); },
    relay() { assert.fail('Unexpected relay'); },
  };
  const session = {
    ...noFacts, identity, device: { identity, storageId: 'self-store' }, signal: sessionAbort.signal,
    isReader: () => true, onChange(listener) { change = listener; return () => {}; },
    async connectPeer() { assert.fail('Unexpected authenticated link'); },
  };
  schedulerOf(session, { now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, visible: true });
  const controller = participateApplication(session, { peers, async openDirectConnection() { assert.fail('Unexpected direct link'); } });
  try {
    await c.advance(0);
    assert.deepEqual(attempts, [0]);
    assert.equal(controller.status.error, 'advertise:peer_discovery_watch_required');
    await c.advance(100);
    change(); // An authority change starts a fresh attempt before the local retry at t+1000.
    await c.flush();
    assert.deepEqual(attempts, [0, 100]);
    assert.equal(controller.status.error, 'advertise:page_rate_limited');
    assert.equal(controller.status.faults.find(fault => fault.stage === 'advertise')?.retryInMs, 8_000);
    await c.advance(900);
    assert.deepEqual(attempts, [0, 100], 'the superseded timer cannot advertise during the server hold');
    change();
    await c.advance(7_099);
    assert.deepEqual(attempts, [0, 100], 'an authority change cannot skip the server hold');
    await c.advance(1);
    assert.deepEqual(attempts, [0, 100, 8_100], 'one scheduled retry runs when the newer hold expires');
    assert.equal(controller.status.error, null);
  } finally { await controller.close(); sessionAbort.abort(); }
});
