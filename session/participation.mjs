import { createPeerIntroductions } from '../contract/introductions.mjs';
import { bytesToHex, decodeRecord, HTTP_SYNC_SOURCE } from '@chronolog/peer-session';
import { openWebSocketConnection } from '@chronolog/peer-session/websocket';
import { readSnapshotBundleHeader } from '@chronolog/peer-session/kernel';
import { acquireHostSync, hostPendingDelivery, onHostPendingDelivery, prefetchMailbox, syncRevisions } from './host-sync.mjs';
import { PEER_TRANSPORT_POLICY } from '../contract/transport-policy.mjs';
import { createHostRevisionTracker } from '../contract/discovery-watch.mjs';
import { markOnce, measure, now as timelineNow, span } from './timeline.mjs';
import { createCheckpointWriter, detectWriterKind } from './checkpoint-writer.mjs';
import { snapshotTrustOf } from './admission.mjs';
import { readinessOf, reads } from './readiness.mjs';
import { backoffDelay, jitteredBackoff, schedulerOf } from './sync-scheduler.mjs';
import { OVERLAY_LIMITS, setOnlinePeers, wantedNeighbours } from './overlay.mjs';
export { PEER_TRANSPORT_POLICY };

function base64ToBytes(text) {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
const failureCode = (cause, fallback) => { const code = cause?.code ?? cause?.message; return typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,95}$/.test(code) ? code : fallback; };
// `peers/invite` answers 404 `peer_unavailable` when the peer has no live invitation
// listener (it left): the directory hint is stale, not the route temporarily down.
const staleHint = cause => [cause, cause?.cause].some(value => value?.code === 'peer_unavailable');
// The host refused a dial: a busy page's 429 (HTTP `peers/invite`), or a signaling or relay
// socket refused at its upgrade (browsers hide that status: `*_refused`, contract/peers.mjs).
const hostRefused = cause => [cause, cause?.cause].some(value => value?.status === 429 ||
  value?.code === 'rendezvous_refused' || value?.code === 'relay_refused');
const retryAfterOf = cause => {
  for (const value of [cause, cause?.cause]) { const ms = Number(value?.retryAfterMs); if (Number.isFinite(ms) && ms > 0) return ms; }
  return 0;
};
const pause = (ms, signal) => new Promise(resolve => {
  const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms); timer.unref?.(); signal.addEventListener('abort', done, { once: true });
  if (signal.aborted) done();
});

/**
 * Host notifications (the discovery socket) reach only the profile's network-role leader tab. It
 * relays each one to the profile's other tabs of the same page (`BroadcastChannel` keyed by the
 * device store and log), so a follower's controllers hear what the leader heard: an administrator
 * tab that is not the leader sees a newcomer's pending admission at once instead of never. Pure
 * push: no timer, nothing sent or held on an idle page.
 */
function openNotificationRelay(session, receive) {
  const none = Object.freeze({ post() {}, close() {} });
  const storageId = session.device?.storageId, logId = session.logId;
  if (typeof globalThis.BroadcastChannel !== 'function' || typeof storageId !== 'string' || typeof logId !== 'string' || !logId) return none;
  let channel;
  try { channel = new globalThis.BroadcastChannel(`tendriller:host-notifications:${storageId}:${logId}`); } catch { return none; }
  channel.unref?.();
  channel.onmessage = ({ data }) => {
    if (data?.type === 'host-notification' && data.notification && typeof data.notification === 'object') receive(data.notification);
  };
  return Object.freeze({
    post(notification) { try { channel.postMessage({ type: 'host-notification', notification }); } catch {} },
    close() { try { channel.close(); } catch {} },
  });
}

/** Optional background introductions. Local authoring and opening never wait for this controller. */
export function participateApplication(session, {
  peers, openDirectConnection,
  configuration = PEER_TRANSPORT_POLICY.configuration,
  directTimeoutMs = PEER_TRANSPORT_POLICY.directTimeoutMs,
  upgradeCooldownMs = 30_000,
  // The higher identity waits this long for the lower one's dial before dialing itself.
  // It must exceed the lower side's discover -> invite latency: simultaneous dials
  // supersede each other's channels and both fail (500 ms degraded e2e convergence).
  passiveDialDelayMs = 1500,
  stableLinkMs = 30_000,
  active: initialActive = true,
  onTransport,
  onNotification,
  // Control ops the host's control bundle covers, from this boot's bootstrap (0: it had none);
  // undefined when unknown (a warm boot): then what this device holds at its first host sync.
  controlSnapshotOps,
  // The snapshot fetch a cold boot started beside its genesis bootstrap (`peers.fetchSnapshot()`),
  // used instead of fetching it again once this controller runs.
  snapshotPrefetch: bootSnapshot = null,
  // Who writes admin checkpoints from here: `agent` (native), `desktop` or `phone`; detected by default.
  writerKind = detectWriterKind(),
  // Checkpoint writer events (`fired`, `suppressed`, `stored`, `rejected`, `skipped`, `audit`).
  onCheckpoint,
  // Overrides for the writer (`random`, `defaults`, clocks); tests only.
  checkpointOptions = {},
  // Read-only visitors on unencrypted public logs skip discovery/WebRTC mesh and pull public feeds/packs.
  passiveViewer = true,
} = {}) {
  if (!Number.isSafeInteger(upgradeCooldownMs) || upgradeCooldownMs < 0 || upgradeCooldownMs > 600_000) throw TypeError('upgradeCooldownMs must be a bounded integer');
  if (!Number.isSafeInteger(passiveDialDelayMs) || passiveDialDelayMs < 0 || passiveDialDelayMs > 30_000) throw TypeError('passiveDialDelayMs must be a bounded integer');
  if (!Number.isSafeInteger(stableLinkMs) || stableLinkMs < 0 || stableLinkMs > 600_000) throw TypeError('stableLinkMs must be a bounded integer');
  if (typeof session?.connectPeer !== 'function' || typeof session.device?.storageId !== 'string' || !session.device.storageId || typeof openDirectConnection !== 'function') throw TypeError('Provide an owned operation-set session and RTC adapter');

  const stop = new AbortController(), signal = AbortSignal.any([stop.signal, session.signal]);
  // Access and settledness of this device, from Chronolog's status and revision only.
  const readiness = readinessOf(session);
  const adapter = createPeerIntroductions({
    peers,
    identity: session.identity.publicKey,
    directTimeoutMs,
    openDirectConnection: options => openDirectConnection({ ...options, configuration, timeoutMs: directTimeoutMs }),
    openRelayConnection: ({ relay, signal: relaySignal }) => openWebSocketConnection(relay, { ready: relay.ready, signal: relaySignal }),
    onTransport,
  });

  const links = new Map(), opening = new Map(), listeners = new Set(), descriptions = new Map();
  const introduced = new Map(), passiveFallbacks = new Map(), stableTimers = new Map();
  const peerRetryCounts = new Map(), peerRetryTimers = new Map();
  let error = null, advertising, advertiseFailures = 0, advertiseRetry = null, passes = 0, connectionRevision = 0;
  // When this controller contacts the host is the session's sync scheduler's (`sync-scheduler.mjs`):
  // it owns the `control`, `mailbox` and `directory` scopes and the checkpoint writer's delays.
  const scheduler = schedulerOf(session);
  let networkActive = Boolean(initialActive);
  let activeRun = null;
  // A follower (participation paused) hears the leader's host notifications (`openNotificationRelay`).
  const relay = openNotificationRelay(session, notification => {
    if (networkActive || signal.aborted) return;
    try { onNotification?.(notification); } catch {}
  });
  signal.addEventListener('abort', () => relay.close(), { once: true });

  // Peer retries and passive dial waits are scheduler tasks (`directory` scope): a dial is a host
  // round (rendezvous, invite, relay), so the scheduler owns when it runs.
  function cancelPassiveFallback(peerId) {
    const handle = passiveFallbacks.get(peerId);
    if (handle !== undefined) { handle.cancel(); passiveFallbacks.delete(peerId); }
  }
  function clearPeerRetry(peerId) {
    const handle = peerRetryTimers.get(peerId);
    if (handle !== undefined) { handle.cancel(); peerRetryTimers.delete(peerId); }
  }
  function resetAllRetryBackoffs() {
    peerRetryCounts.clear();
    advertiseFailures = 0;
    dialHold.failures = 0; dialHold.until = 0;
    scheduler.resetBackoff();
    for (const handle of peerRetryTimers.values()) handle.cancel();
    peerRetryTimers.clear();
    pumpDials();
  }
  // One retry per peer: 1 s doubling to 2 min with a random 0-25% stretch, never sooner than the
  // host's Retry-After (a neighbour that keeps failing, e.g. its relay refused by the plan, costs
  // a few requests an hour; host sync still carries its facts). Only a neighbour this device
  // still wants is dialed again; a network change or discovery reconnect resets the backoff.
  function schedulePeerRetry(peer, cause) {
    if (signal.aborted || !networkActive || peerRetryTimers.has(peer.identity) || links.has(peer.identity) || opening.has(peer.identity)) return;
    const count = peerRetryCounts.get(peer.identity) ?? 0;
    peerRetryCounts.set(peer.identity, count + 1);
    const delay = jitteredBackoff(count + 1, { retryAfterMs: retryAfterOf(cause), maxMs: 120_000 });
    const handle = scheduler.dirty('directory', { at: scheduler.now() + delay, reason: 'peer-retry', task: () => {
      if (peerRetryTimers.get(peer.identity) === handle) peerRetryTimers.delete(peer.identity);
      if (signal.aborted || !networkActive || links.has(peer.identity) || opening.has(peer.identity)) return;
      if (session.isReader(peer.identity) && wantedSet().has(peer.identity)) dial(peer);
    } });
    peerRetryTimers.set(peer.identity, handle);
  }
  function schedulePassiveFallback(peer) {
    if (signal.aborted || !networkActive || passiveDialDelayMs === 0 || passiveFallbacks.has(peer.identity) || links.has(peer.identity) || opening.has(peer.identity)) return;
    markOnce('participation:passive-wait', { delayMs: passiveDialDelayMs });
    const handle = scheduler.dirty('directory', { at: scheduler.now() + passiveDialDelayMs, reason: 'passive-dial', task: () => {
      if (passiveFallbacks.get(peer.identity) === handle) passiveFallbacks.delete(peer.identity);
      if (signal.aborted || !networkActive || links.has(peer.identity) || opening.has(peer.identity) || !session.isReader(peer.identity)) return;
      if (wantedSet().has(peer.identity)) dial(peer, { fallbackDial: true });
    } });
    passiveFallbacks.set(peer.identity, handle);
  }

  // --- Overlay (session/overlay.mjs) ---
  // This device links its overlay neighbours among the online readers, not every reader: writes
  // still reach everyone because Chronolog forwards each fact to its other links. Memoized per
  // online reader set.
  // `preferPeers(ids)` adds peers this device links beside its neighbours (a call's members, for
  // full-mesh media): the other side accepts while it has room.
  let overlayKey = null, overlayWanted = new Set(), preferred = new Set();
  function wantedSet() {
    const online = lastDirectory.map(peer => peer.identity).filter(id => session.isReader(id)).sort();
    const key = `${online.join()}|${[...preferred].join()}`;
    if (key !== overlayKey) {
      overlayKey = key;
      overlayWanted = wantedNeighbours(session.identity.publicKey, online);
      for (const id of preferred) if (online.includes(id)) overlayWanted.add(id);
    }
    return overlayWanted;
  }
  /** Close one link that is not an overlay neighbour, so a neighbour gets its slot. */
  function makeRoom(peerId) {
    const wanted = wantedSet();
    if (!wanted.has(peerId)) return false;
    const spare = [...links.keys()].find(id => !wanted.has(id) && !opening.has(id));
    if (spare === undefined) return false;
    retire(spare); changed();
    return true;
  }
  let reconcileQueued = false;
  /** Dial the overlay neighbours not linked yet (coalesced: one pass per microtask). */
  function reconcileLinks() {
    if (reconcileQueued) return;
    reconcileQueued = true;
    queueMicrotask(() => {
      reconcileQueued = false;
      if (signal.aborted || !networkActive || isPassivePublicViewer()) return;
      const wanted = wantedSet();
      for (const peer of lastDirectory)
        if (wanted.has(peer.identity) && !links.has(peer.identity) && !opening.has(peer.identity) && session.isReader(peer.identity)) dial(peer);
    });
  }

  // --- Bounded dialing ---
  // At most OVERLAY_LIMITS.dials outgoing dials at once, in order, one entry per peer. A dial the
  // host refused (429, or a socket refused at its upgrade) holds every queued dial: 1 s doubling
  // to 60 s, jittered, never sooner than Retry-After; a new link resets it. Invitations (the other
  // side already dialed) are answered at once.
  // `epoch` counts holds: dials refused together (one wave, started under the same hold) count once.
  const dialQueue = new Map(), dialHold = { failures: 0, until: 0, epoch: 0 };
  let dialsInFlight = 0, dialHoldTask = null;
  /** Queue one dial of `peer`; resolves when that dial ended (or was dropped). */
  function dial(peer, { promote = false, fallbackDial = false } = {}) {
    if (signal.aborted || !networkActive) return Promise.resolve();
    const queued = dialQueue.get(peer.identity), done = queued?.done ?? Promise.withResolvers();
    dialQueue.set(peer.identity, { peer, promote: promote || Boolean(queued?.promote), fallbackDial: fallbackDial || Boolean(queued?.fallbackDial), done });
    pumpDials();
    return done.promise;
  }
  function holdDials(cause, epoch) {
    if (epoch === dialHold.epoch) { dialHold.failures++; dialHold.epoch++; }
    dialHold.until = Math.max(dialHold.until, scheduler.now() + jitteredBackoff(Math.max(1, dialHold.failures), { retryAfterMs: retryAfterOf(cause) }));
  }
  function pumpDials() {
    if (signal.aborted || !networkActive) { for (const item of dialQueue.values()) item.done.resolve(); dialQueue.clear(); return; }
    if (!dialQueue.size) return;
    if (dialHold.until > scheduler.now()) {
      if (!dialHoldTask) dialHoldTask = scheduler.dirty('directory', { at: dialHold.until, reason: 'dial-hold', task: () => { dialHoldTask = null; pumpDials(); } });
      return;
    }
    for (const [peerId, item] of dialQueue) {
      if (dialsInFlight >= OVERLAY_LIMITS.dials) break;
      dialQueue.delete(peerId);
      if (links.has(peerId) && !item.promote || opening.has(peerId) || !item.promote && !wantedSet().has(peerId)) { item.done.resolve(); continue; }
      dialsInFlight++;
      void connect(item.peer, undefined, item.promote, item.fallbackDial).finally(() => { dialsInFlight--; item.done.resolve(); pumpDials(); });
    }
  }

  const status = () => Object.freeze({
    phase: signal.aborted ? 'closed' : links.size ? 'connected' : opening.size ? 'connecting' : 'disconnected',
    connectedPeers: Object.freeze([...links.keys()].sort()),
    connectionRevision,
    pendingConnections: opening.size,
    error,
  });
  const changed = () => { for (const listener of listeners) { try { listener(status()); } catch {} } };

  const isPassivePublicViewer = () => passiveViewer !== false &&
    session.genesis?.privateLog === false &&
    typeof session.isWriter === 'function' &&
    !session.isWriter(session.identity.publicKey) &&
    !session.isAdministrator?.(session.identity.publicKey);

  // `advertising` belongs to one network run: a pause drops it (`stopNetworkLoops`), so a run
  // that resumes while a paused run's request is still unwinding starts its own instead of
  // joining one whose signal is already aborted. A failed advertisement is retried by a
  // scheduler task after the one backoff policy (1 s doubling to 60 s, Retry-After first).
  function advertise() {
    if (signal.aborted || !networkActive || advertising || isPassivePublicViewer()) return advertising;
    const runSignal = activeRun?.signal ?? signal;
    const pass = advertising = adapter.discovery.advertise({ identity: session.identity.publicKey, storageId: session.device.storageId }, { signal: runSignal }).then(() => {
      advertiseFailures = 0; advertiseRetry?.cancel(); advertiseRetry = null;
      if (error?.startsWith('advertise:')) { error = null; changed(); }
    }, cause => {
      if (runSignal.aborted) return;
      error = `advertise:${failureCode(cause, 'advertisement_unavailable')}`; changed();
      if (advertiseRetry) return;
      const at = scheduler.now() + backoffDelay(++advertiseFailures, cause?.retryAfterMs);
      advertiseRetry = scheduler.dirty('directory', { at, reason: 'advertise-retry', task: () => { advertiseRetry = null; return advertise(); } });
    }).finally(() => { if (advertising === pass) advertising = undefined; });
    return pass;
  }

  function retire(peerId) {
    const stale = links.get(peerId);
    if (!stale) return;
    void stale.close().catch(() => {});
    if (links.get(peerId) === stale) { links.delete(peerId); descriptions.delete(peerId); connectionRevision++; }
  }

  async function connect(peer, invitation, promote = false, fallbackDial = false) {
    if (signal.aborted || !networkActive || peer.identity === session.identity.publicKey) return;
    const runSignal = activeRun?.signal ?? signal;
    const upgrade = promote || typeof invitation?.channel === 'string' && invitation.channel.startsWith('direct:');
    if (invitation !== undefined) {
      cancelPassiveFallback(peer.identity);
      clearPeerRetry(peer.identity);
      if ((links.has(peer.identity) || opening.has(peer.identity)) && introduced.get(peer.identity) === invitation?.channel) return;
      opening.get(peer.identity)?.abort(new Error('PEER_CONNECTION_SUPERSEDED'));
      if (!upgrade) retire(peer.identity);
    }
    if (opening.has(peer.identity) && invitation === undefined) return;
    // A full device takes a new link only for an overlay neighbour, closing a link that is not one.
    if (!links.has(peer.identity) && links.size + opening.size >= OVERLAY_LIMITS.links && !makeRoom(peer.identity)) return;
    if (upgrade ? !links.has(peer.identity) || promote && descriptions.get(peer.identity)?.kind !== 'relay' : links.has(peer.identity)) return;
    if (invitation === undefined && !promote && !fallbackDial && session.identity.publicKey > peer.identity) {
      schedulePassiveFallback(peer);
      return;
    }
    cancelPassiveFallback(peer.identity);
    clearPeerRetry(peer.identity);
    const controller = new AbortController(), connectionSignal = AbortSignal.any([runSignal, controller.signal]);
    opening.set(peer.identity, controller); introduced.set(peer.identity, invitation?.channel); changed();
    let connection, route, shouldRetryPeer = false, failure;
    const dialStartedAt = timelineNow(), holdEpoch = dialHold.epoch;
    const dialKind = promote ? 'upgrade' : invitation !== undefined ? 'invited' : fallbackDial ? 'fallback' : 'dial';
    try {
      const target = { peer, ...(invitation === undefined ? {} : { invitation }) };
      connection = await (promote ? adapter.transport.upgrade(target, { signal: connectionSignal }) : adapter.transport.open(target, { signal: connectionSignal }));
      if (upgrade) { connectionSignal.throwIfAborted(); retire(peer.identity); }
      route = adapter.transport.describe(connection); descriptions.set(peer.identity, route);
      const link = await session.connectPeer({ connection, peerIdentity: peer.identity, signal: connectionSignal });
      if (runSignal.aborted || link.signal.aborted) {
        if (descriptions.get(peer.identity) === route) descriptions.delete(peer.identity);
        await link.close();
        if (!runSignal.aborted) shouldRetryPeer = true;
        return;
      }
      links.set(peer.identity, link); connectionRevision++; error = null;
      dialHold.failures = 0; staleCounts.delete(peer.identity); cancelStaleRead(peer.identity);
      if (route?.kind === 'relay') schedulePromotion(peer.identity);
      const linked = measure('participation:link', dialStartedAt, { kind: dialKind, route: route?.kind ?? null });
      markOnce('participation:first-link', linked.detail);
      const previousStable = stableTimers.get(peer.identity);
      if (previousStable !== undefined) { clearTimeout(previousStable); stableTimers.delete(peer.identity); }
      if (stableLinkMs === 0) {
        peerRetryCounts.delete(peer.identity);
      } else {
        const stableTimer = setTimeout(() => {
          if (stableTimers.get(peer.identity) === stableTimer) stableTimers.delete(peer.identity);
          if (links.get(peer.identity) === link) peerRetryCounts.delete(peer.identity);
        }, stableLinkMs);
        stableTimer.unref?.();
        stableTimers.set(peer.identity, stableTimer);
      }
      link.signal.addEventListener('abort', () => {
        const timer = stableTimers.get(peer.identity);
        if (timer !== undefined) { clearTimeout(timer); stableTimers.delete(peer.identity); }
        if (links.get(peer.identity) === link) {
          links.delete(peer.identity); descriptions.delete(peer.identity); connectionRevision++;
          promotionTasks.get(peer.identity)?.cancel(); promotionTasks.delete(peer.identity); promotionCounts.delete(peer.identity);
        }
        changed();
        if (!runSignal.aborted) schedulePeerRetry(peer);
      }, { once: true });
    } catch (cause) {
      if (route && descriptions.get(peer.identity) === route && !links.has(peer.identity)) descriptions.delete(peer.identity);
      try { await connection?.close(); } catch {}
      if (!connectionSignal.aborted && !links.has(peer.identity)) {
        const code = failureCode(cause, 'peer_connection_unavailable');
        error = `connect:${code}`;
        if (code === 'PEER_MESSAGE_FRAME_TOO_LARGE') {
          void maybeCollectGarbage({ force: true });
        }
        if (staleHint(cause)) {
          // Forget the hint and its backoff; the next directory read decides whether to dial again.
          // A peer whose invitation listener was only reconnecting keeps its advertisement, so the
          // directory may never change: read it again after a backoff (15 s doubling to 2 min).
          clearPeerRetry(peer.identity); peerRetryCounts.delete(peer.identity);
          lastDirectory = lastDirectory.filter(entry => entry.identity !== peer.identity);
          const stale = (staleCounts.get(peer.identity) ?? 0) + 1;
          staleCounts.set(peer.identity, stale);
          // A task, not a mark: a mark would merge into any earlier pending directory mark. Any
          // directory read or a link to the peer before it fires decides instead (cancelStaleRead),
          // so a hint that went stale while a peer reconnected costs no request once settled.
          cancelStaleRead(peer.identity);
          const handle = scheduler.dirty('directory', { at: scheduler.now() + jitteredBackoff(stale, { minMs: 15_000, maxMs: 120_000 }), reason: 'stale-hint',
            task: () => { if (staleReads.get(peer.identity) === handle) staleReads.delete(peer.identity); return refresh(['directory'], 'stale-hint'); } });
          staleReads.set(peer.identity, handle);
        } else {
          // Answering another's invitation is its dial to retry, not this device's.
          shouldRetryPeer = invitation === undefined; failure = cause;
          if (hostRefused(cause)) holdDials(cause, holdEpoch);
        }
      }
    } finally {
      if (opening.get(peer.identity) === controller) opening.delete(peer.identity);
      changed();
      if (shouldRetryPeer) schedulePeerRetry(peer, failure);
    }
  }

  const promoted = new Map(), staleCounts = new Map(), staleReads = new Map();
  function cancelStaleRead(peerId) {
    const handle = staleReads.get(peerId);
    if (handle !== undefined) { handle.cancel(); staleReads.delete(peerId); }
  }
  // A relay link upgrades to direct by itself too: the lower identity retries the promotion
  // after 30 s, doubling to 10 min (jittered), while the link stays relayed. A network change,
  // focus or wake (`reconsiderConnections`) still tries at once.
  const promotionCounts = new Map(), promotionTasks = new Map();
  function schedulePromotion(peerId) {
    if (signal.aborted || !networkActive || promotionTasks.has(peerId) || session.identity.publicKey > peerId) return;
    if (!links.has(peerId) || descriptions.get(peerId)?.kind !== 'relay') return;
    const count = (promotionCounts.get(peerId) ?? 0) + 1;
    promotionCounts.set(peerId, count);
    const delay = jitteredBackoff(count, { minMs: Math.max(30_000, upgradeCooldownMs), maxMs: 600_000 });
    const handle = scheduler.dirty('directory', { at: scheduler.now() + delay, reason: 'relay-upgrade', task: async () => {
      if (promotionTasks.get(peerId) === handle) promotionTasks.delete(peerId);
      if (!links.has(peerId) || descriptions.get(peerId)?.kind !== 'relay' || opening.has(peerId)) return;
      promoted.set(peerId, scheduler.now());
      await dial({ identity: peerId, route: null }, { promote: true });
      schedulePromotion(peerId);
    } });
    promotionTasks.set(peerId, handle);
  }
  function promoteRelays() {
    if (signal.aborted || !networkActive) return Promise.resolve();
    const now = scheduler.now();
    for (const peerId of promoted.keys()) if (!links.has(peerId)) promoted.delete(peerId);
    const work = [...links.keys()].filter(peerId => descriptions.get(peerId)?.kind === 'relay' && !opening.has(peerId) &&
      now - (promoted.get(peerId) ?? -Infinity) >= upgradeCooldownMs);
    for (const peerId of work) promoted.set(peerId, now);
    return Promise.allSettled(work.map(peerId => dial({ identity: peerId, route: null }, { promote: true }))).then(() => undefined);
  }

  let snapshotChecked = false;
  let lastDirectory = [];
  // The host sync-v3 link (`host-sync.mjs`), held while this controller owns the network.
  let hostSync = null;

  // A device with no history adopts the host's (encrypted) snapshot instead of replaying every
  // operation. The ciphertext is fetched while the device still waits for its epoch key, and the
  // mailbox scope waits until the snapshot is adopted or declined (`holdMailbox`): otherwise
  // stored envelopes arrive first and the session no longer wants a snapshot bootstrap. An
  // adopted snapshot's covered envelopes are then fetched after the ones it does not cover
  // (`coverMailbox`), so first data costs only the history newer than the snapshot. While the key
  // is missing, the envelopes newer than the snapshot are prefetched too (`prefetchMailbox`, still
  // ciphertext) and merged right after the snapshot is adopted, so first data waits for no round.
  let snapshotPrefetch = bootSnapshot ? span('participation:snapshot-boot-fetch', () => Promise.resolve(bootSnapshot)).catch(() => null) : null;
  let mailboxPrefetch = null, snapshotWaiting = false, hydrating = null, hydrateAgain = false;
  const holdMailbox = () => !snapshotChecked || snapshotWaiting;
  function settleSnapshot() {
    const held = holdMailbox();
    snapshotChecked = true; snapshotWaiting = false; snapshotPrefetch = null;
    return held;
  }
  /** Coalesced: the onChange and refresh paths share one check and import; a call meanwhile checks again after it. */
  function maybeHydrateFromSnapshot() {
    if (hydrating) { hydrateAgain = true; return hydrating; }
    hydrating = (async () => {
      do { hydrateAgain = false; await hydrateFromSnapshot(); } while (hydrateAgain && !snapshotChecked);
    })().finally(() => { hydrating = null; });
    return hydrating;
  }
  async function hydrateFromSnapshot() {
    if (snapshotChecked || signal.aborted || !networkActive) return;
    if (typeof peers.fetchSnapshot !== 'function' || typeof session.importMaterializedSnapshot !== 'function' ||
      typeof session.wantsSnapshotBootstrap !== 'function') {
      settleSnapshot();
      return;
    }
    const isPrivate = session.genesis?.privateLog !== false;
    let released = false;
    try {
      // A reload during the first visit, before the adopted snapshot was verified, needs nothing
      // here: Chronolog stores a provisionally adopted bundle and re-adopts it when it opens.
      if (!session.wantsSnapshotBootstrap()) { released = settleSnapshot(); }
      else {
        snapshotPrefetch ??= span('participation:snapshot-fetch', () => peers.fetchSnapshot({ signal }).catch(() => null));
        const fetched = await snapshotPrefetch;
        const epoch = typeof session.currentEpoch === 'function' ? session.currentEpoch() : -1;
        // A private log's epoch is unknown (-1) until its control state arrives: wait for it too,
        // rather than try an import that cannot open and give the snapshot up.
        const keyMissing = isPrivate && typeof session.hasEpochKey === 'function' && (epoch < 0 || !session.hasEpochKey(epoch));
        if (!fetched?.bytes?.byteLength) released = settleSnapshot();
        else if (keyMissing) {
          snapshotWaiting = true; // Adopted once the epoch key arrives (onChange).
          if (isPrivate) mailboxPrefetch ??= readSnapshotBundleHeader(fetched.bytes, session.logId).catch(() => null)
            .then(header => prefetchMailbox(peers, { covered: header?.envelopes?.ids ?? [], signal })).catch(() => null);
        } else {
          // The hold lasts until the coverage is known, so no mailbox request asks for covered history.
          const adopted = await span('participation:snapshot-import', () => session.importMaterializedSnapshot(fetched.bytes).catch(() => false), { bytes: fetched.bytes.byteLength });
          if (adopted) {
            const header = await readSnapshotBundleHeader(fetched.bytes, session.logId).catch(() => null);
            if (isPrivate && header?.envelopes?.ids?.length) hostSync?.coverMailbox(header.envelopes.ids);
            else if (!isPrivate && header?.ops?.ids?.length) hostSync?.coverControl(header.ops.ids);
            markOnce('participation:snapshot-adopted', { provisional: session.snapshotProvisional === true });
          }
          // The envelopes prefetched while waiting: what the snapshot does not cover. A view that
          // must not wait for their fold reads the adopted state unsettled
          // (`readView({ settled: false })`, the starter's `adoptedStateReads`).
          const buffered = await mailboxPrefetch;
          mailboxPrefetch = null;
          await buffered?.merge(session).catch(() => {});
          released = settleSnapshot();
        }
      }
    } catch { released = settleSnapshot(); }
    // The mailbox scope was held: what is newer than the snapshot follows with a fresh round
    // (the running pass's, or one marked by the caller: `hydrateOutsideRound`).
    if (released) mailboxReleased = true;
  }
  let mailboxReleased = false;
  /** A hydration outside a round (a key arrived): a released mailbox gets its round. */
  function hydrateOutsideRound(reason) {
    void maybeHydrateFromSnapshot().then(() => {
      if (!mailboxReleased) return;
      mailboxReleased = false;
      if (networkActive && !signal.aborted) scheduler.dirty('mailbox', { urgency: 'urgent', reason });
    });
  }

  // Admin checkpoints (checkpoint-writer.mjs): after each completed host sync the writer weighs
  // a cold device's replay against this device's export and upload, waits a random delay scaled
  // by the online administrators, and stands down when a sync shows a newer host checkpoint.
  const checkpoints = typeof peers.uploadSnapshot === 'function' && typeof session.exportMaterializedSnapshot === 'function'
    ? createCheckpointWriter({
      // The writer's delays are scheduler tasks (`checkpoint` scope), not timers of its own.
      setTimer: (fn, delay) => scheduler.dirty('checkpoint', { at: scheduler.now() + delay, reason: 'checkpoint-writer', task: fn }),
      clearTimer: handle => handle?.cancel?.(),
      ...checkpointOptions, session, signal, kind: writerKind, onEvent: onCheckpoint,
      upload: bytes => span('participation:checkpoint-upload', () => peers.uploadSnapshot(bytes, { signal }), { bytes: bytes.byteLength }),
      onlineAdmins: () => new Set(lastDirectory.map(peer => peer.identity)
        .filter(id => id !== session.identity.publicKey && session.isAdministrator?.(id))).size,
    })
    : null;
  signal.addEventListener('abort', () => checkpoints?.close(), { once: true });
  function maybeWriteCheckpoint() {
    if (!checkpoints || signal.aborted || !networkActive || !snapshotChecked) return;
    void checkpoints.evaluate().catch(() => {});
  }

  // Control bundle (`session.exportControlSnapshot`, no replay: the control kernel holds it) that
  // never-opened devices adopt from the bootstrap. Offered after a host sync only once this device
  // holds CONTROL_SNAPSHOT_STEP more control ops than the host's bundle is known to cover, so a
  // boot, a reload or an idle page never uploads; any answer (stored, stale, coverage) or failure
  // moves the mark, so there is no retry loop. The host bounds the rate the same way.
  const CONTROL_SNAPSHOT_STEP = 16, CONTROL_SNAPSHOT_MAX_BYTES = 8 * 1024 * 1024;
  let controlSnapshotMark = Number.isSafeInteger(controlSnapshotOps) && controlSnapshotOps >= 0 ? controlSnapshotOps : null;
  let controlUploading = false;
  function maybeUploadControlSnapshot() {
    if (controlUploading || signal.aborted || !networkActive || session.genesis?.privateLog === false) return;
    // Paranoid mode or snapshot trust none: no device adopts another's bundle, so none is offered.
    if (snapshotTrustOf(session.topic?.('$admission')) === 'none') return;
    if (typeof peers.uploadControlSnapshot !== 'function' || typeof session.exportControlSnapshot !== 'function' || typeof session.factIds !== 'function') return;
    const held = session.factIds('public').size;
    if (controlSnapshotMark === null) { controlSnapshotMark = held; return; }
    if (held - controlSnapshotMark < CONTROL_SNAPSHOT_STEP) return;
    const ready = readiness.value;
    if (!reads(ready.access) || ready.control !== 'own') return;
    controlUploading = true;
    void (async () => {
      try {
        const bundle = await session.exportControlSnapshot({ includeReachableCas: false, minOps: CONTROL_SNAPSHOT_STEP });
        if (!bundle || bundle.byteLength > CONTROL_SNAPSHOT_MAX_BYTES) return;
        await span('participation:control-snapshot-upload', () => peers.uploadControlSnapshot(bundle, { signal }).catch(() => null), { bytes: bundle.byteLength });
      } catch {} finally { controlSnapshotMark = held; }
    })().finally(() => { controlUploading = false; });
  }

  let gcInFlight = null, lastGcAt = 0, opsSinceGc = 0;
  function maybeCollectGarbage({ force = false } = {}) {
    if (signal.aborted || typeof session.collectGarbage !== 'function') return Promise.resolve();
    const now = scheduler.now();
    const minInterval = force ? 30_000 : 600_000;
    if (gcInFlight || now - lastGcAt < minInterval) return gcInFlight ?? Promise.resolve();
    lastGcAt = now;
    opsSinceGc = 0;
    gcInFlight = Promise.resolve()
      .then(() => session.collectGarbage())
      .catch(() => {})
      .finally(() => { gcInFlight = null; });
    return gcInFlight;
  }

  const ALL_SCOPES = Object.freeze(['control', 'directory', 'mailbox']);
  const revisions = createHostRevisionTracker();

  /**
   * This run's host link. A link that closed while the network is still owned (nothing but a
   * pause or the session's close should close it) is replaced, so a round never keeps failing
   * on a closed link.
   */
  function liveHostSync() {
    if (hostSync?.signal.aborted && activeRun && !activeRun.signal.aborted && !signal.aborted) {
      hostSync.release();
      hostSync = acquireHostSync(session, peers, { holdMailbox, publicFeed });
    }
    return hostSync;
  }

  /**
   * One host round over sync-v3 (`critical`: a control pass instead of waiting for a running
   * round's mailbox). A round's first sync is shared by its owners (`ctx.once`: the admission
   * controller's control sync is the same request). Failures reach the scheduler, which backs
   * the scope off.
   */
  const hostRound = options => {
    const link = networkActive && !signal.aborted ? liveHostSync() : null;
    return link ? span('participation:host-sync', () => link.synchronize(options)) : Promise.resolve(null);
  };
  // A round's shared sync belongs to the network run that started it: a pause and resume
  // in between (another run) syncs on its own.
  const ctxRuns = new WeakMap();
  const sharedWith = ctx => {
    if (!ctx) return null;
    if (!ctxRuns.has(ctx)) ctxRuns.set(ctx, activeRun);
    return ctxRuns.get(ctx) === activeRun ? ctx : null;
  };
  // Edge-cached public feed state for passive viewers (`!privateLog && !canWrite`).
  let lastPublicSeq = 0, lastPublicControlRev = '', lastPublicEtag = null;
  const seenPublicPacks = new Set();
  async function pullPublicFeed(runSignal) {
    if (typeof peers.fetchPublicFeed !== 'function') return null;
    const feed = await peers.fetchPublicFeed({
      sinceSeq: lastPublicSeq,
      sinceControl: lastPublicControlRev,
      ...(lastPublicEtag ? { ifNoneMatch: lastPublicEtag } : {}),
      signal: runSignal,
    }).catch(() => null);
    if (!feed) return null;
    if (feed.notModified) {
      if (feed.etag) lastPublicEtag = feed.etag;
      return session.missingCasDependencies?.().length ? null : { control: { converged: true, pulled: 0 }, mailbox: null };
    }
    if (feed.logId !== session.logId || !Number.isSafeInteger(feed.tailSeq) || feed.tailSeq < lastPublicSeq) return null;
    let pulled = 0;
    const mergePublicOps = async publicOps => {
      if (publicOps.length === 0) return;
      await session.mergeFacts({ publicOps, encryptedEnvelopes: [], casNodes: [], retentions: [], evidence: [] }, { source: HTTP_SYNC_SOURCE });
      pulled += publicOps.length;
    };
    await mergePublicOps((feed.controlOps ?? []).map(base64ToBytes));
    if (feed.snapshot?.hash && typeof session.wantsSnapshotBootstrap === 'function' && session.wantsSnapshotBootstrap() &&
      typeof session.importMaterializedSnapshot === 'function' && typeof peers.fetchSnapshotByHash === 'function') {
      const snap = await peers.fetchSnapshotByHash(feed.snapshot.hash, { signal: runSignal }).catch(() => null);
      if (snap?.bytes?.byteLength) {
        const adopted = await session.importMaterializedSnapshot(snap.bytes).catch(() => false);
        if (adopted) {
          const header = await readSnapshotBundleHeader(snap.bytes, session.logId).catch(() => null);
          if (header?.ops?.ids?.length) hostSync?.coverControl(header.ops.ids);
          markOnce('participation:snapshot-adopted', { provisional: session.snapshotProvisional === true });
        }
      }
    }
    for (const pack of feed.packs ?? []) {
      if (seenPublicPacks.has(pack.hash)) continue;
      const raw = await peers.fetchPublicPack?.(pack.hash, { signal: runSignal }).catch(() => null);
      if (!raw || raw.byteLength !== pack.bytes) return null;
      const hash = bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', raw)));
      if (hash !== pack.hash) return null;
      const decoded = decodeRecord(raw);
      if (decoded.format !== 'tendril-public-pack/v1' || decoded.logId !== session.logId ||
          decoded.firstSeq !== pack.firstSeq || decoded.lastSeq !== pack.lastSeq ||
          !Array.isArray(decoded.ops) || decoded.ops.length !== pack.count ||
          decoded.ops.some(op => !(op instanceof Uint8Array))) return null;
      await mergePublicOps(decoded.ops);
      seenPublicPacks.add(pack.hash);
    }
    await mergePublicOps((feed.tailOps ?? []).map(base64ToBytes));
    lastPublicSeq = feed.tailSeq;
    if (feed.more) scheduler.dirty('control', { urgency: 'urgent', reason: 'public-feed-tail' });
    if (session.missingCasDependencies?.().length) return null;
    if (typeof feed.controlRevision === 'string') {
      lastPublicControlRev = feed.controlRevision;
      revisions.observe('control', feed.controlRevision);
    }
    if (typeof feed.mailboxRevision === 'string') revisions.observe('mailbox', feed.mailboxRevision);
    lastPublicEtag = feed.more ? null : feed.etag;
    return { control: { converged: !feed.more, pulled, meta: { controlRevision: feed.controlRevision, mailboxRevision: feed.mailboxRevision } }, mailbox: null };
  }

  const publicFeed = {
    enabled: () => isPassivePublicViewer() && hostPendingDelivery(session) === 0 && typeof peers.fetchPublicFeed === 'function',
    pull: () => pullPublicFeed(activeRun?.signal ?? signal),
  };
  async function synchronizeHost(ctx, { critical = false } = {}) {
    const shared = sharedWith(ctx);
    const result = await (shared ? shared.once('host-round', () => hostRound({ critical })) : hostRound({ critical }));
    if (!result) return null;
    checkpoints?.observe(result?.mailbox?.meta ?? result?.control?.meta);
    const seen = syncRevisions(result);
    if (typeof seen.control === 'string') revisions.observe('control', seen.control);
    if (typeof seen.mailbox === 'string') revisions.observe('mailbox', seen.mailbox);
    return result;
  }

  async function readDirectory(runSignal) {
    if (isPassivePublicViewer()) return;
    const directory = await span('participation:directory', () => adapter.discovery.readDirectory({ signal: runSignal }));
    revisions.observe('directory', directory.revision);
    lastDirectory = directory.peers;
    setOnlinePeers(session, directory.peers.map(peer => peer.identity));
    reconcileLinks();
    // A stale hint's re-read is moot once this read dropped the peer or it is linked or being
    // dialed again; a listed peer that nothing dials keeps it (it is the only redial).
    const listed = new Set(directory.peers.map(peer => peer.identity));
    for (const peerId of [...staleReads.keys()]) {
      if (!listed.has(peerId) || links.has(peerId) || opening.has(peerId) || dialQueue.has(peerId)) cancelStaleRead(peerId);
    }
    if (error?.startsWith('discovery:')) error = null;
  }

  // Only scopes the host changed since this session last read them cost a request.
  // A notification arriving during a pass (e.g. the first ready while the boot
  // refresh is in flight) is judged against that pass's response revisions.
  let deferredNotification;
  function evaluateNotification() {
    // Judged once every round part that reads this controller's scopes has ended.
    if (passes || !deferredNotification || ALL_SCOPES.some(scope => scheduler.pending(scope))) return;
    const notification = deferredNotification;
    deferredNotification = undefined;
    const stale = revisions.stale(notification, ALL_SCOPES);
    if (stale.length) void refresh(stale, 'changed');
  }

  /** Re-read the given host scopes (default all): marks them for the scheduler's next round. */
  function refresh(scopes = ALL_SCOPES, reason = 'refresh') {
    if (!networkActive || signal.aborted) return Promise.resolve();
    return Promise.all([...scopes].map(scope => scheduler.dirty(scope, { reason, urgency: 'urgent' }).done)).then(() => undefined);
  }

  // This controller's scopes in a scheduler round. Peer discovery and connection never wait
  // behind host sync or the snapshot; the snapshot check precedes the mailbox round so held
  // mailbox facts follow it. A pause ends a pass without counting as a failure.
  const stopOwning = scheduler.own(['control', 'mailbox', 'directory'], async (scopes, reasons, ctx) => {
    if (!networkActive || signal.aborted || !activeRun) return;
    const runSignal = activeRun.signal;
    passes++;
    let directoryFailed = false;
    // A pause ends this pass at once: its requests unwind on their aborted signal in the
    // background, and the next run's rounds never wait for them.
    let onPause;
    const paused = new Promise(resolve => { onPause = resolve; if (runSignal.aborted) resolve(); else runSignal.addEventListener('abort', resolve, { once: true }); });
    try {
      const work = Promise.all([
        (async () => {
          if (scopes.has('mailbox')) {
            await maybeHydrateFromSnapshot();
            const released = mailboxReleased;
            mailboxReleased = false;
            // This round's sync is shared; a mailbox it held (the snapshot check was still
            // pending) gets a round of its own once the hold is released.
            const result = await synchronizeHost(ctx);
            if (released && result?.mailboxHeld) await synchronizeHost(null);
          } else if (scopes.has('control')) {
            // A device with no history checks for the host's snapshot before control facts
            // arrive (on a public log they are the history it would otherwise replay).
            if (!snapshotChecked) await maybeHydrateFromSnapshot();
            const released = mailboxReleased;
            mailboxReleased = false;
            const result = await synchronizeHost(ctx, { critical: true });
            if (released && result?.mailboxHeld) scheduler.dirty('mailbox', { urgency: 'urgent', reason: 'snapshot-released' });
          }
          else return;
          maybeWriteCheckpoint();
          maybeUploadControlSnapshot();
        })(),
        scopes.has('directory') ? readDirectory(runSignal).catch(cause => { directoryFailed = true; throw cause; }) : undefined,
      ]);
      work.catch(() => {});
      await Promise.race([paused, work]);
    } catch (cause) {
      if (runSignal.aborted || signal.aborted) return;
      if (directoryFailed) error = `discovery:${failureCode(cause, 'discovery_unavailable')}`;
      throw cause;
    } finally {
      runSignal.removeEventListener('abort', onPause);
      passes--;
      changed();
    }
  }, { settled: () => evaluateNotification() });

  async function observe(kind, runSignal, consume) {
    let failures = 0;
    while (!runSignal.aborted) {
      try {
        if (kind === 'invitations') void advertise();
        const iter = kind === 'invitations'
          ? adapter.discovery.invitations({ signal: runSignal, onReady: () => { failures = 0; } })
          : adapter.discovery[kind]({ signal: runSignal });
        for await (const value of iter) { failures = 0; await consume(value); }
      } catch (cause) {
        if (!runSignal.aborted) { error = `discovery:${failureCode(cause, 'discovery_unavailable')}`; changed(); }
      }
      // A refused socket (a busy page) returns after a jittered backoff, not with every other refused device.
      if (!runSignal.aborted) await pause(jitteredBackoff(++failures, { maxMs: 30_000 }), runSignal);
    }
  }

  let observersDone = Promise.resolve();
  let invitationsStarted = false, notificationsStarted = false;
  const publicFeedPoll = scheduler.fallback('public-feed', {
    scopes: ['control'], active: () => networkActive && isPassivePublicViewer(),
    delay: () => 5_000 + Math.random() * 5_000,
  });
  function ensureInvitationsLoop(runSignal) {
    if (invitationsStarted || isPassivePublicViewer() || runSignal.aborted) return;
    invitationsStarted = true;
    const invitations = observe('invitations', runSignal, async invitation => {
      if (session.isReader(invitation.peer.identity)) void connect(invitation.peer, invitation.token);
      else void refresh().then(() => { if (session.isReader(invitation.peer.identity)) return connect(invitation.peer, invitation.token); });
    });
    observersDone = Promise.allSettled([observersDone, invitations]).then(() => undefined);
  }
  function ensureNotificationsLoop(runSignal) {
    if (notificationsStarted || isPassivePublicViewer() || runSignal.aborted) return;
    notificationsStarted = true;
    const notifications = observe('notifications', runSignal, async notification => {
      if (notification.type === 'ready') {
        markOnce('participation:notifications-ready');
        resetAllRetryBackoffs();
        void advertise();
      }
      try { onNotification?.(notification); } catch {}
      relay.post(notification);
      deferredNotification = notification;
      evaluateNotification();
    });
    observersDone = Promise.allSettled([observersDone, notifications]).then(() => undefined);
  }
  function startNetworkLoops() {
    if (signal.aborted || activeRun) return;
    const ctrl = new AbortController();
    const runSignal = AbortSignal.any([signal, ctrl.signal]);
    activeRun = { ctrl, signal: runSignal };
    invitationsStarted = false;
    notificationsStarted = false;
    hostSync = acquireHostSync(session, peers, { holdMailbox, publicFeed });
    ensureNotificationsLoop(runSignal);
    ensureInvitationsLoop(runSignal);
    if (isPassivePublicViewer()) publicFeedPoll.arm();
    void refresh();
    armAwaiting(); // admission wake
  }

  function stopNetworkLoops() {
    awaiting.disarm(); // admission wake
    publicFeedPoll.disarm();
    advertiseRetry?.cancel(); advertiseRetry = null;
    hostSync?.release(); hostSync = null;
    // The paused run's requests unwind on its aborted signal; the next run starts its own.
    advertising = undefined;
    for (const handle of passiveFallbacks.values()) handle.cancel();
    passiveFallbacks.clear();
    for (const handle of staleReads.values()) handle.cancel();
    staleReads.clear();
    for (const handle of peerRetryTimers.values()) handle.cancel();
    peerRetryTimers.clear();
    for (const item of dialQueue.values()) item.done.resolve();
    dialQueue.clear(); dialHoldTask?.cancel(); dialHoldTask = null;
    for (const handle of promotionTasks.values()) handle.cancel();
    promotionTasks.clear(); promotionCounts.clear();
    for (const timer of stableTimers.values()) clearTimeout(timer);
    stableTimers.clear();
    for (const controller of opening.values()) controller.abort(new Error('PARTICIPATION_PAUSED'));
    opening.clear();
    if (activeRun) {
      const current = activeRun;
      activeRun = null;
      current.ctrl.abort(new Error('PARTICIPATION_PAUSED'));
    }
    const closingLinks = [...links.values()];
    links.clear(); descriptions.clear();
    if (closingLinks.length) {
      connectionRevision++;
      changed();
      for (const link of closingLinks) void link.close().catch(() => {});
    }
  }

  function setActive(next) {
    const desired = Boolean(next);
    if (signal.aborted || networkActive === desired) return;
    networkActive = desired;
    if (desired) {
      resetAllRetryBackoffs();
      startNetworkLoops();
    } else {
      stopNetworkLoops();
    }
  }

  const sessionDiagnostics = typeof session.diagnostics === 'function' ? session.diagnostics.bind(session) : null;
  async function diagnostics() {
    const rows = sessionDiagnostics ? await sessionDiagnostics() : [...links.keys()].map(peerId => ({ peerId, kind: 'unknown' }));
    return (Array.isArray(rows) ? rows : []).map(row => {
      const route = row && descriptions.get(row.peerId);
      if (!route) return row;
      const { reason: _, ...rest } = row;
      return { ...rest, kind: route.kind, ...(route.kind === 'relay' && route.reason ? { reason: route.reason } : {}) };
    });
  }

  let annotated = false;
  try { Object.defineProperty(session, 'diagnostics', { value: diagnostics, configurable: true, writable: true }); annotated = true; } catch {}

  // --- Admission wake (first visit while awaiting admission) ---
  // A device awaiting admission on a private log must not depend on one push: while it is not a
  // reader the scheduler's bounded `awaiting` fallback runs its control rounds (shared with the
  // admission controller's: 1 s doubling to 5 s for two minutes, then once a minute, so a device
  // left waiting for a human's approval stays cheap; paused while hidden), and the moment it
  // becomes one it runs a mailbox round (which first adopts the waiting snapshot and merges the
  // prefetched envelopes).
  // Becoming a reader is not always a change notice: with a provisional control bundle adopted
  // at boot (`status.controlSnapshot`), access decisions wait for this replica's own control
  // replay, whose completion is only a status notice. The session's readiness (`readiness.mjs`)
  // watches both and names the edge (`became-reader`).
  const awaitingAdmission = () => !reads(readiness.value.access);
  const controlReplaying = () => readiness.value.control === 'provisional';
  const awaiting = scheduler.fallback('awaiting', {
    scopes: ['control', 'admissions'],
    active: () => networkActive && !signal.aborted && awaitingAdmission(),
    // A provisional control bundle still replaying decides nothing yet; its settling
    // (`control-settled`) resumes the rounds.
    skip: controlReplaying,
    // While it waits on a push, the device also checks that its discovery socket still answers
    // (a ping; a missing pong reopens it, and `ready` re-reads every scope). Only here: an idle
    // admitted page keeps zero traffic and timers.
    onFire: () => adapter.discovery.probe?.(),
  });
  function armAwaiting() { if (networkActive && !signal.aborted && awaitingAdmission()) awaiting.arm(); }
  // This device just became a reader: its first reader round.
  const stopBecameReader = readiness.on('became-reader', () => {
    awaiting.disarm();
    markOnce('participation:reader');
    if (!networkActive || signal.aborted) return;
    // The admission controller's pass already read control: the mailbox round adopts the
    // waiting snapshot (which releases the held mailbox) before it reconciles.
    scheduler.dirty('mailbox', { urgency: 'urgent', reason: 'became-reader' });
    void advertise();
    reconcileLinks();
  });
  // The control replay settled without making this device a reader: resume the waiting rounds.
  const stopControlSettled = readiness.on('control-settled', () => { if (awaitingAdmission()) armAwaiting(); });
  // --- end admission wake ---

  const stopAuthority = session.onChange(() => {
    opsSinceGc += 1;
    if (opsSinceGc >= 200) void maybeCollectGarbage();
    if (!networkActive) return;
    // A newly admitted device receives its epoch key through a control change, not
    // a host scope this controller re-reads; adopt the waiting snapshot then.
    if (!snapshotChecked) hydrateOutsideRound('snapshot-released');
    if (activeRun) {
      if (isPassivePublicViewer()) publicFeedPoll.arm();
      else {
        const promoted = publicFeedPoll.armed;
        publicFeedPoll.disarm();
        ensureNotificationsLoop(activeRun.signal);
        ensureInvitationsLoop(activeRun.signal);
        if (promoted) void refresh(['directory'], 'became-active-peer');
      }
    }
    void advertise();
    reconcileLinks();
  });

  if (networkActive) startNetworkLoops();

  const closed = new Promise(resolve => {
    let stopping = false;
    const shutdown = () => {
      if (stopping) return; stopping = true; stopAuthority(); stopBecameReader(); stopControlSettled(); stopOwning(); awaiting.release(); publicFeedPoll.release();
      if (annotated && session.diagnostics === diagnostics) { try { delete session.diagnostics; } catch {} }
      const closingLinks = [...links.values()];
      stopNetworkLoops();
      void Promise.allSettled(closingLinks.map(link => link.close())).finally(async () => {
        await observersDone;
        resolve();
      });
    };
    signal.addEventListener('abort', shutdown, { once: true });
    if (signal.aborted) shutdown();
  });

  // Owner extension forwarding host delivery to the tab: `delivery.pending` and
  // `{ topic: 'delivery', state: { pending } }` (the page runtime's durable-storage signal).
  function preferPeers(ids = []) {
    preferred = new Set([...ids].filter(id => typeof id === 'string' && id !== session.identity.publicKey).slice(0, OVERLAY_LIMITS.links));
    reconcileLinks();
  }

  const deliveryExtension = Object.freeze({
    async call(name, args = []) {
      // A tab's call room links the other joined call members directly (`preferPeers`); `[]` clears.
      if (name === 'participation.preferPeers') {
        const ids = Array.isArray(args?.[0]) ? args[0].filter(id => typeof id === 'string' && /^[0-9a-f]{64}$/u.test(id)) : [];
        preferPeers(ids);
        return { preferred: [...preferred] };
      }
      if (name !== 'delivery.pending') throw Object.assign(Error('EXTENSION_UNKNOWN'), { code: 'EXTENSION_UNKNOWN' });
      return { pending: hostPendingDelivery(session) };
    },
    subscribe(listener) {
      return onHostPendingDelivery(session, pending => { try { listener({ topic: 'delivery', state: { pending } }); } catch {} });
    },
  });

  return Object.freeze({
    get status() { return status(); },
    get active() { return networkActive; },
    extensions: deliveryExtension,
    signal,
    closed,
    onStatus(listener) { listeners.add(listener); try { listener(status()); } catch {} return () => listeners.delete(listener); },
    diagnostics,
    onlinePeers: () => lastDirectory.map(peer => peer.identity),
    setActive,
    /** Also link these online readers (at most OVERLAY_LIMITS.links in all), e.g. a call's members. */
    preferPeers,
    reconsiderConnections() {
      resetAllRetryBackoffs();
      if (!networkActive) return Promise.resolve();
      adapter.discovery.probe?.();
      return Promise.all([refresh(), promoteRelays()]).then(() => undefined);
    },
    resume() {
      resetAllRetryBackoffs();
      if (networkActive) adapter.discovery.probe?.();
      return refresh();
    },
    async close() { stop.abort(new Error('PARTICIPATION_CLOSED')); await closed; },
  });
}
