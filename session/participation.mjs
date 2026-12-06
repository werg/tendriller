import { createPeerIntroductions } from '../contract/introductions.mjs';
import { openWebSocketConnection } from '@chronolog/peer-session/websocket';
import { readSnapshotBundleHeader } from '@chronolog/peer-session/kernel';
import { acquireHostSync, hostPendingDelivery, onHostPendingDelivery, prefetchMailbox, syncRevisions } from './host-sync.mjs';
import { PEER_TRANSPORT_POLICY } from '../contract/transport-policy.mjs';
import { createHostRevisionTracker } from '../contract/discovery-watch.mjs';
import { markOnce, measure, now as timelineNow, span } from './timeline.mjs';
import { createCheckpointWriter, detectWriterKind } from './checkpoint-writer.mjs';
import { paranoidOf } from './admission.mjs';
import { readinessOf, reads } from './readiness.mjs';
import { backoffDelay, jitteredBackoff, schedulerOf } from './sync-scheduler.mjs';
import { connectionKey, neighboursOf, OVERLAY_LIMITS, onlinePeersOf, setOnlinePeers } from './overlay.mjs';
export { PEER_TRANSPORT_POLICY };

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
 * One read of a page by a viewer that keeps nothing between runs (a Git clone of a public page, a
 * one-shot CLI read): stage an available snapshot candidate, then fetch and independently replay
 * the original operations through sync-v3 and the host's archived history segments. A candidate's
 * declared coverage is a requirement to satisfy, never evidence that this reader holds the facts.
 * Resolves `{ snapshot, round }`; a failed round rejects.
 */
export async function readPublicPage(session, peers, { signal } = {}) {
  let staged = false, required = [];
  if (typeof peers?.fetchSnapshot === 'function' && session.wantsSnapshotBootstrap?.()) {
    const fetched = await peers.fetchSnapshot({ signal }).catch(() => null);
    if (fetched?.bytes?.byteLength && await session.importMaterializedSnapshot(fetched.bytes).catch(() => false)) {
      staged = true;
      required = (await readSnapshotBundleHeader(fetched.bytes, session.logId).catch(() => null))?.ops?.ids ?? [];
    }
  }
  const handle = acquireHostSync(session, peers);
  let round;
  try {
    // One-shot callers cannot leave required originals to a background backfill after release.
    round = await handle.synchronize();
  } finally { handle.release(); }
  // Missing archived facts and every candidate-covered operation must actually be held.
  // Importing a sealed candidate cannot turn a partial read into a complete repository.
  const owed = [...new Set([...required, ...(round?.control?.unavailable ?? [])])];
  if (owed.length) {
    const held = session.factIds('public');
    const missing = owed.filter(id => !held.has(id));
    if (missing.length) throw Object.assign(new Error(`${missing.length} archived operation(s) could not be read from the host's history segments.`), { code: 'HISTORY_INCOMPLETE', missing });
  }
  return { snapshot: staged, round };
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
} = {}) {
  if (!Number.isSafeInteger(upgradeCooldownMs) || upgradeCooldownMs < 0 || upgradeCooldownMs > 600_000) throw TypeError('upgradeCooldownMs must be a bounded integer');
  if (!Number.isSafeInteger(passiveDialDelayMs) || passiveDialDelayMs < 0 || passiveDialDelayMs > 30_000) throw TypeError('passiveDialDelayMs must be a bounded integer');
  if (!Number.isSafeInteger(stableLinkMs) || stableLinkMs < 0 || stableLinkMs > 600_000) throw TypeError('stableLinkMs must be a bounded integer');
  if (typeof session?.connectPeer !== 'function' || typeof session.device?.storageId !== 'string' || !session.device.storageId || typeof openDirectConnection !== 'function') throw TypeError('Provide an owned operation-set session and RTC adapter');

  const stop = new AbortController(), signal = AbortSignal.any([stop.signal, session.signal]);
  // Access and settledness of this device, from Chronolog's status and revision only.
  const readiness = readinessOf(session);
  // This tab's connection: every tab of a device networks for itself under the shared device key,
  // as its own instance (docs/MULTI_TAB.md). Peer state below is keyed by connection
  // (`connectionKey`), so two tabs of one remote device are two peers.
  const instance = crypto.randomUUID();
  const selfKey = connectionKey(session.identity.publicKey, instance);
  const keyOf = peer => connectionKey(peer.identity, peer.instance);
  const identityOfKey = key => key.slice(0, key.indexOf('/'));
  // A linked connection as a dial target (a promotion re-dials it directly).
  const peerOfKey = key => ({ identity: identityOfKey(key), instance: key.slice(key.indexOf('/') + 1), route: null });
  const adapter = createPeerIntroductions({
    peers,
    identity: session.identity.publicKey,
    instance,
    directTimeoutMs,
    openDirectConnection: options => openDirectConnection({ ...options, configuration, timeoutMs: directTimeoutMs }),
    openRelayConnection: ({ relay, signal: relaySignal }) => openWebSocketConnection(relay, { ready: relay.ready, signal: relaySignal }),
    onTransport,
  });

  const links = new Map(), opening = new Map(), listeners = new Set(), descriptions = new Map();
  const introduced = new Map(), passiveFallbacks = new Map(), stableTimers = new Map();
  const peerRetryCounts = new Map(), peerRetryTimers = new Map();
  const faults = new Map();
  let faultRevision = 0, invitationPause, advertiseRenewed = false, advertiseHoldUntil = 0;
  let advertising, advertiseFailures = 0, advertiseRetry = null, passes = 0, connectionRevision = 0;
  function recordFault(stage, category, cause, fallback, retryInMs) {
    const code = failureCode(cause, fallback);
    const previous = faults.get(stage), at = new Date().toISOString();
    const reason = cause?.cause ? failureCode(cause.cause, undefined) : undefined;
    faults.set(stage, Object.freeze({ stage, code: category + ':' + code, revision: ++faultRevision,
      count: previous?.code === category + ':' + code ? previous.count + 1 : 1,
      firstAt: previous?.code === category + ':' + code ? previous.firstAt : at, lastAt: at,
      ...(reason ? { cause: reason } : {}), ...(retryInMs !== undefined ? { retryInMs } : {}) }));
  }
  // When this controller contacts the host is the session's sync scheduler's (`sync-scheduler.mjs`):
  // it owns the `control`, `mailbox` and `directory` scopes and the checkpoint writer's delays.
  const scheduler = schedulerOf(session);
  // `activeRun`: this controller owns the network (host rounds). `peerRun`: within it, this device
  // is a `peer` (`readiness.role`) and runs discovery, invitations and links; a viewer has none.
  let activeRun = null, peerRun = null;
  const peering = () => peerRun !== null && !peerRun.signal.aborted;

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
    if (!peering() || peerRetryTimers.has(keyOf(peer)) || links.has(keyOf(peer)) || opening.has(keyOf(peer))) return;
    const count = peerRetryCounts.get(keyOf(peer)) ?? 0;
    peerRetryCounts.set(keyOf(peer), count + 1);
    const delay = jitteredBackoff(count + 1, { retryAfterMs: retryAfterOf(cause), maxMs: 120_000 });
    const handle = scheduler.dirty('directory', { at: scheduler.now() + delay, reason: 'peer-retry', task: () => {
      if (peerRetryTimers.get(keyOf(peer)) === handle) peerRetryTimers.delete(keyOf(peer));
      if (!peering() || links.has(keyOf(peer)) || opening.has(keyOf(peer))) return;
      if (wantedSet().has(keyOf(peer))) dial(peer);
    } });
    peerRetryTimers.set(keyOf(peer), handle);
  }
  function schedulePassiveFallback(peer) {
    if (!peering() || passiveDialDelayMs === 0 || passiveFallbacks.has(keyOf(peer)) || links.has(keyOf(peer)) || opening.has(keyOf(peer))) return;
    markOnce('participation:passive-wait', { delayMs: passiveDialDelayMs });
    const handle = scheduler.dirty('directory', { at: scheduler.now() + passiveDialDelayMs, reason: 'passive-dial', task: () => {
      if (passiveFallbacks.get(keyOf(peer)) === handle) passiveFallbacks.delete(keyOf(peer));
      if (!peering() || links.has(keyOf(peer)) || opening.has(keyOf(peer))) return;
      if (wantedSet().has(keyOf(peer))) dial(peer, { fallbackDial: true });
    } });
    passiveFallbacks.set(keyOf(peer), handle);
  }

  // --- Overlay (session/overlay.mjs) ---
  // This device links its overlay neighbours among the online peers, not every reader: writes
  // still reach everyone because Chronolog forwards each fact to its other links. Memoized per
  // directory read, preference and control revision (roles change with membership).
  // `preferPeers(ids)` adds peers this device links beside its neighbours (a call's members, for
  // full-mesh media): the other side accepts while it has room.
  let overlayKey = null, overlayWanted = new Set(), preferred = new Set();
  function wantedSet() {
    const key = [lastDirectory, [...preferred].join(), session.revision?.()?.digest ?? null];
    if (!overlayKey || key.some((part, i) => part !== overlayKey[i])) {
      overlayKey = key;
      overlayWanted = neighboursOf(session, lastDirectory, { instance, preferred });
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
      if (!peering()) return;
      const wanted = wantedSet();
      for (const peer of lastDirectory)
        if (wanted.has(keyOf(peer)) && !links.has(keyOf(peer)) && !opening.has(keyOf(peer))) dial(peer);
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
    if (!peering()) return Promise.resolve();
    const queued = dialQueue.get(keyOf(peer)), done = queued?.done ?? Promise.withResolvers();
    dialQueue.set(keyOf(peer), { peer, promote: promote || Boolean(queued?.promote), fallbackDial: fallbackDial || Boolean(queued?.fallbackDial), done });
    pumpDials();
    return done.promise;
  }
  function holdDials(cause, epoch) {
    if (epoch === dialHold.epoch) { dialHold.failures++; dialHold.epoch++; }
    dialHold.until = Math.max(dialHold.until, scheduler.now() + jitteredBackoff(Math.max(1, dialHold.failures), { retryAfterMs: retryAfterOf(cause) }));
  }
  function pumpDials() {
    if (!peering()) { for (const item of dialQueue.values()) item.done.resolve(); dialQueue.clear(); return; }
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
    // Device identities (a remote device with two tabs linked counts once).
    connectedPeers: Object.freeze([...new Set([...links.keys()].map(identityOfKey))].sort()),
    connectionRevision,
    pendingConnections: opening.size,
    error: ['invitations', 'advertise', 'notifications', 'directory', ...(links.size ? [] : ['connect'])]
      .map(stage => faults.get(stage)?.code).find(Boolean) ?? null,
    faults: Object.freeze([...faults.values()]),
    routes: Object.freeze([...new Set([...links.keys()].map(id => descriptions.get(id)?.kind ?? 'unknown'))].sort()),
  });
  const changed = () => { armIsolated(); for (const listener of listeners) { try { listener(status()); } catch {} } };

  // `advertising` belongs to one peer run: a pause or demotion drops it (`stopPeerLoops`), so a run
  // that resumes while a paused run's request is still unwinding starts its own instead of
  // joining one whose signal is already aborted. A failed advertisement is retried by a
  // scheduler task after the one backoff policy (1 s doubling to 5 min, Retry-After first).
  function recheckAdvertisement() {
    if (advertiseHoldUntil > scheduler.now()) return;
    if (advertising) { advertiseRenewed = true; return; }
    void advertise();
  }
  function advertise() {
    if (!peering() || advertiseHoldUntil > scheduler.now() || advertising) return advertising;
    const runSignal = peerRun.signal;
    const pass = advertising = adapter.discovery.advertise({ identity: session.identity.publicKey, storageId: session.device.storageId }, { signal: runSignal }).then(() => {
      if (runSignal.aborted) return;
      advertiseFailures = 0; advertiseHoldUntil = 0; advertiseRetry?.cancel(); advertiseRetry = null;
      if (faults.delete('advertise')) changed();
    }, cause => {
      if (runSignal.aborted) return;
      const retryAfter = retryAfterOf(cause);
      const delay = backoffDelay(++advertiseFailures, retryAfter);
      let at = scheduler.now() + delay;
      if (retryAfter) {
        // A readiness/change edge can start an advertisement while a local
        // retry is still queued. A newer server hold supersedes that timer
        // and prevents any edge noted during this request from retrying early.
        at = advertiseHoldUntil = Math.max(advertiseHoldUntil, at);
        advertiseRenewed = false;
        advertiseRetry?.cancel();
        advertiseRetry = null;
      }
      recordFault('advertise', 'advertise', cause, 'advertisement_unavailable', delay); changed();
      if (advertiseRetry) return;
      const retry = scheduler.dirty('directory', { at, reason: 'advertise-retry', task: () => {
        if (advertiseRetry !== retry) return;
        advertiseRetry = null;
        return advertise();
      } });
      advertiseRetry = retry;
    }).finally(() => {
      if (advertising !== pass) return;
      advertising = undefined;
      if (advertiseRenewed && !runSignal.aborted) {
        advertiseRenewed = false;
        advertiseRetry?.cancel(); advertiseRetry = null;
        void advertise();
      }
    });
    return pass;
  }

  function retire(peerId) {
    const stale = links.get(peerId);
    if (!stale) return;
    void stale.close().catch(() => {});
    if (links.get(peerId) === stale) { links.delete(peerId); descriptions.delete(peerId); connectionRevision++; }
  }

  async function connect(peer, invitation, promote = false, fallbackDial = false) {
    if (!peering() || peer.identity === session.identity.publicKey) return;
    const runSignal = peerRun.signal;
    const upgrade = promote || typeof invitation?.channel === 'string' && invitation.channel.startsWith('direct:');
    if (invitation !== undefined) {
      cancelPassiveFallback(keyOf(peer));
      clearPeerRetry(keyOf(peer));
      if ((links.has(keyOf(peer)) || opening.has(keyOf(peer))) && introduced.get(keyOf(peer)) === invitation?.channel) return;
      opening.get(keyOf(peer))?.abort(new Error('PEER_CONNECTION_SUPERSEDED'));
      if (!upgrade) retire(keyOf(peer));
    }
    if (opening.has(keyOf(peer)) && invitation === undefined) return;
    // A full device takes a new link only for an overlay neighbour, closing a link that is not one.
    if (!links.has(keyOf(peer)) && links.size + opening.size >= OVERLAY_LIMITS.links && !makeRoom(keyOf(peer))) return;
    if (upgrade ? !links.has(keyOf(peer)) || promote && descriptions.get(keyOf(peer))?.kind !== 'relay' : links.has(keyOf(peer))) return;
    if (invitation === undefined && !promote && !fallbackDial && selfKey > keyOf(peer)) {
      schedulePassiveFallback(peer);
      return;
    }
    cancelPassiveFallback(keyOf(peer));
    clearPeerRetry(keyOf(peer));
    const controller = new AbortController(), connectionSignal = AbortSignal.any([runSignal, controller.signal]);
    opening.set(keyOf(peer), controller); introduced.set(keyOf(peer), invitation?.channel); changed();
    let connection, route, shouldRetryPeer = false, failure;
    const dialStartedAt = timelineNow(), holdEpoch = dialHold.epoch;
    const dialKind = promote ? 'upgrade' : invitation !== undefined ? 'invited' : fallbackDial ? 'fallback' : 'dial';
    try {
      const target = { peer, ...(invitation === undefined ? {} : { invitation }) };
      connection = await (promote ? adapter.transport.upgrade(target, { signal: connectionSignal }) : adapter.transport.open(target, { signal: connectionSignal }));
      if (upgrade) { connectionSignal.throwIfAborted(); retire(keyOf(peer)); }
      route = adapter.transport.describe(connection); descriptions.set(keyOf(peer), route);
      const link = await session.connectPeer({ connection, peerIdentity: peer.identity, signal: connectionSignal });
      if (runSignal.aborted || link.signal.aborted) {
        if (descriptions.get(keyOf(peer)) === route) descriptions.delete(keyOf(peer));
        await link.close();
        if (!runSignal.aborted) shouldRetryPeer = true;
        return;
      }
      links.set(keyOf(peer), link); connectionRevision++; faults.delete('connect');
      dialHold.failures = 0; staleCounts.delete(keyOf(peer)); cancelStaleRead(keyOf(peer));
      if (route?.kind === 'relay') schedulePromotion(keyOf(peer));
      const linked = measure('participation:link', dialStartedAt, { kind: dialKind, route: route?.kind ?? null });
      markOnce('participation:first-link', linked.detail);
      const previousStable = stableTimers.get(keyOf(peer));
      if (previousStable !== undefined) { clearTimeout(previousStable); stableTimers.delete(keyOf(peer)); }
      if (stableLinkMs === 0) {
        peerRetryCounts.delete(keyOf(peer));
      } else {
        const stableTimer = setTimeout(() => {
          if (stableTimers.get(keyOf(peer)) === stableTimer) stableTimers.delete(keyOf(peer));
          if (links.get(keyOf(peer)) === link) peerRetryCounts.delete(keyOf(peer));
        }, stableLinkMs);
        stableTimer.unref?.();
        stableTimers.set(keyOf(peer), stableTimer);
      }
      link.signal.addEventListener('abort', () => {
        const timer = stableTimers.get(keyOf(peer));
        if (timer !== undefined) { clearTimeout(timer); stableTimers.delete(keyOf(peer)); }
        if (links.get(keyOf(peer)) === link) {
          links.delete(keyOf(peer)); descriptions.delete(keyOf(peer)); connectionRevision++;
          promotionTasks.get(keyOf(peer))?.cancel(); promotionTasks.delete(keyOf(peer)); promotionCounts.delete(keyOf(peer));
        }
        changed();
        if (!runSignal.aborted) schedulePeerRetry(peer);
      }, { once: true });
    } catch (cause) {
      if (route && descriptions.get(keyOf(peer)) === route && !links.has(keyOf(peer))) descriptions.delete(keyOf(peer));
      try { await connection?.close(); } catch {}
      if (!connectionSignal.aborted && !links.has(keyOf(peer))) {
        const code = failureCode(cause, 'peer_connection_unavailable');
        recordFault('connect', 'connect', cause, 'peer_connection_unavailable');
        if (code === 'PEER_MESSAGE_FRAME_TOO_LARGE') {
          void maybeCollectGarbage({ force: true });
        }
        if (staleHint(cause)) {
          // Forget the hint and its backoff; the next directory read decides whether to dial again.
          // A peer whose invitation listener was only reconnecting keeps its advertisement, so the
          // directory may never change: read it again after a backoff (15 s doubling to 2 min).
          clearPeerRetry(keyOf(peer)); peerRetryCounts.delete(keyOf(peer));
          lastDirectory = lastDirectory.filter(entry => keyOf(entry) !== keyOf(peer));
          const stale = (staleCounts.get(keyOf(peer)) ?? 0) + 1;
          staleCounts.set(keyOf(peer), stale);
          // A task, not a mark: a mark would merge into any earlier pending directory mark. Any
          // directory read or a link to the peer before it fires decides instead (cancelStaleRead),
          // so a hint that went stale while a peer reconnected costs no request once settled.
          cancelStaleRead(keyOf(peer));
          const handle = scheduler.dirty('directory', { at: scheduler.now() + jitteredBackoff(stale, { minMs: 15_000, maxMs: 120_000 }), reason: 'stale-hint',
            task: () => { if (staleReads.get(keyOf(peer)) === handle) staleReads.delete(keyOf(peer)); return refresh(['directory'], 'stale-hint'); } });
          staleReads.set(keyOf(peer), handle);
        } else {
          // A failed answer to another's invitation is retried here too: the other side may be
          // backing off, or unable to reach this device's listener, and an unchanged directory
          // dials nothing new. The higher identity's retry waits out its passive delay first.
          shouldRetryPeer = true; failure = cause;
          if (hostRefused(cause)) holdDials(cause, holdEpoch);
        }
      }
    } finally {
      if (opening.get(keyOf(peer)) === controller) opening.delete(keyOf(peer));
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
    if (!peering() || promotionTasks.has(peerId) || selfKey > peerId) return;
    if (!links.has(peerId) || descriptions.get(peerId)?.kind !== 'relay') return;
    const count = (promotionCounts.get(peerId) ?? 0) + 1;
    promotionCounts.set(peerId, count);
    const delay = jitteredBackoff(count, { minMs: Math.max(30_000, upgradeCooldownMs), maxMs: 600_000 });
    const handle = scheduler.dirty('directory', { at: scheduler.now() + delay, reason: 'relay-upgrade', task: async () => {
      if (promotionTasks.get(peerId) === handle) promotionTasks.delete(peerId);
      if (!links.has(peerId) || descriptions.get(peerId)?.kind !== 'relay' || opening.has(peerId)) return;
      promoted.set(peerId, scheduler.now());
      await dial(peerOfKey(peerId), { promote: true });
      schedulePromotion(peerId);
    } });
    promotionTasks.set(peerId, handle);
  }
  function promoteRelays() {
    if (!peering()) return Promise.resolve();
    const now = scheduler.now();
    for (const peerId of promoted.keys()) if (!links.has(peerId)) promoted.delete(peerId);
    const work = [...links.keys()].filter(peerId => descriptions.get(peerId)?.kind === 'relay' && !opening.has(peerId) &&
      now - (promoted.get(peerId) ?? -Infinity) >= upgradeCooldownMs);
    for (const peerId of work) promoted.set(peerId, now);
    return Promise.allSettled(work.map(peerId => dial(peerOfKey(peerId), { promote: true }))).then(() => undefined);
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
    if (snapshotChecked || signal.aborted) return;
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
            // Continuous participation may prioritize newer control facts while backfilling
            // originals. This scheduling hint neither makes candidate state readable nor completes
            // a one-shot read; readPublicPage instead requires actual held original operations.
            else if (!isPrivate && header?.ops?.ids?.length) hostSync?.coverControl(header.ops.ids);
            markOnce('participation:snapshot-adopted', { pendingVerification: session.status?.snapshot === 'pending-verification' });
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
      if (!signal.aborted) scheduler.dirty('mailbox', { urgency: 'urgent', reason });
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
      onlineAdmins: () => (onlinePeersOf(session) ?? []).filter(id => id !== session.identity.publicKey && session.isAdministrator?.(id)).length,
      // Backfill every original fact needed for independent snapshot verification first.
    })
    : null;
  signal.addEventListener('abort', () => checkpoints?.close(), { once: true });
  function maybeWriteCheckpoint() {
    if (!checkpoints || signal.aborted || !snapshotChecked) return;
    void checkpoints.evaluate().catch(() => {});
  }

  // Control bundle (`session.exportControlSnapshot`, no replay: the control kernel holds it) that
  // never-opened devices adopt from the bootstrap. Offered after a host sync only once this device
  // holds CONTROL_SNAPSHOT_STEP more control ops than the host's bundle is known to cover, so a
  // boot, a reload or an idle page never uploads; a real upload attempt moves the mark whether
  // stored, refused or failed. An unavailable export remains retryable after another sync.
  // The host bounds the rate the same way.
  const CONTROL_SNAPSHOT_STEP = 16, CONTROL_SNAPSHOT_MAX_BYTES = 8 * 1024 * 1024;
  let controlSnapshotMark = Number.isSafeInteger(controlSnapshotOps) && controlSnapshotOps >= 0 ? controlSnapshotOps : null;
  let controlUploading = false;
  function pendingWork() {
    const checkpoint = checkpoints?.pendingWork ?? { evaluating: false, scheduled: false, deferred: false, writing: false };
    const scheduled = scheduler.work(['control', 'admissions', 'mailbox', 'directory']);
    return Object.freeze({
      // A checkpoint backoff still belongs to preceding activity, even before its next
      // HTTP request. Deferred work waits for new activity; audits replay held facts locally.
      network: scheduled.scheduled || scheduled.running || checkpoint.evaluating || checkpoint.scheduled || checkpoint.writing || controlUploading,
      checkpoint: Object.freeze(checkpoint),
      controlSnapshot: controlUploading,
    });
  }
  function maybeUploadControlSnapshot() {
    if (controlUploading || signal.aborted || session.genesis?.privateLog === false) return;
    // Paranoid mode or snapshot trust none: no device adopts another's bundle, so none is offered.
    if (paranoidOf(session.topic?.('$admission'))) return;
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
        if (signal.aborted || !activeRun || !reads(readiness.value.access) || readiness.value.control !== 'own') return;
        controlSnapshotMark = held;
        await span('participation:control-snapshot-upload', () => peers.uploadControlSnapshot(bundle, { signal }).catch(() => null), { bytes: bundle.byteLength });
      } catch {}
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
      hostSync = acquireHostSync(session, peers, { holdMailbox });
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
    const link = activeRun && !signal.aborted ? liveHostSync() : null;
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

  async function readDirectory() {
    if (!peering()) return;
    const directory = await span('participation:directory', () => adapter.discovery.readDirectory({ signal: peerRun.signal }));
    revisions.observe('directory', directory.revision);
    lastDirectory = directory.peers;
    setOnlinePeers(session, directory.peers);
    reconcileLinks();
    armIsolated();
    // A stale hint's re-read is moot once this read dropped the peer or it is linked or being
    // dialed again; a listed peer that nothing dials keeps it (it is the only redial).
    const listed = new Set(directory.peers.map(keyOf));
    for (const peerId of [...staleReads.keys()]) {
      if (!listed.has(peerId) || links.has(peerId) || opening.has(peerId) || dialQueue.has(peerId)) cancelStaleRead(peerId);
    }
    faults.delete('directory');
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
    if (signal.aborted) return Promise.resolve();
    return Promise.all([...scopes].map(scope => scheduler.dirty(scope, { reason, urgency: 'urgent' }).done)).then(() => undefined);
  }

  // This controller's scopes in a scheduler round. Peer discovery and connection never wait
  // behind host sync or the snapshot; the snapshot check precedes the mailbox round so held
  // mailbox facts follow it. A pause ends a pass without counting as a failure.
  const stopOwning = scheduler.own(['control', 'mailbox', 'directory'], async (scopes, reasons, ctx) => {
    if (signal.aborted || !activeRun) return;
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
          let result;
          if (scopes.has('mailbox')) {
            await maybeHydrateFromSnapshot();
            const released = mailboxReleased;
            mailboxReleased = false;
            // This round's sync is shared; a mailbox it held (the snapshot check was still
            // pending) gets a round of its own once the hold is released.
            result = await synchronizeHost(ctx);
            if (released && result?.mailboxHeld) result = await synchronizeHost(null);
          } else if (scopes.has('control')) {
            // A device with no history checks for the host's snapshot before control facts
            // arrive (on a public log they are the history it would otherwise replay).
            if (!snapshotChecked) await maybeHydrateFromSnapshot();
            const released = mailboxReleased;
            mailboxReleased = false;
            result = await synchronizeHost(ctx, { critical: true });
            if (released && result?.mailboxHeld) scheduler.dirty('mailbox', { urgency: 'urgent', reason: 'snapshot-released' });
          }
          else return;
          // A failed sync throws; a paused or replaced run cannot refresh checkpoint activity.
          if (!result || runSignal.aborted || signal.aborted || activeRun?.signal !== runSignal) return;
          maybeWriteCheckpoint();
          maybeUploadControlSnapshot();
        })(),
        scopes.has('directory') ? readDirectory().catch(cause => { directoryFailed = true; throw cause; }) : undefined,
      ]);
      work.catch(() => {});
      await Promise.race([paused, work]);
    } catch (cause) {
      if (runSignal.aborted || signal.aborted) return;
      if (directoryFailed) recordFault('directory', 'discovery', cause, 'discovery_unavailable');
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
      let cause;
      const ready = () => {
        if (runSignal.aborted) return;
        failures = 0;
        if (faults.delete(kind)) changed();
      };
      try {
        const iter = kind === 'invitations'
          ? adapter.discovery.invitations({ signal: runSignal, onReady: () => { ready(); recheckAdvertisement(); } })
          : adapter.discovery[kind]({ signal: runSignal });
        for await (const value of iter) {
          if (kind === 'notifications' && value.type === 'ready') ready();
          failures = 0;
          await consume(value);
        }
      } catch (error) { cause = error; }
      if (runSignal.aborted) return;
      // Do not ignore Retry-After. A newly ready discovery watch proves the
      // host is reachable and may cut short only a local invitation backoff.
      const serverDelay = retryAfterOf(cause);
      const delay = jitteredBackoff(++failures, { maxMs: 30_000, retryAfterMs: serverDelay });
      recordFault(kind, 'discovery', cause, kind === 'invitations' ? 'invitation_closed' : 'discovery_closed', delay);
      const wake = kind === 'invitations' && !serverDelay ? new AbortController() : null;
      if (wake) invitationPause = wake;
      changed();
      await pause(delay, wake ? AbortSignal.any([runSignal, wake.signal]) : runSignal);
      if (invitationPause === wake) invitationPause = undefined;
      if (wake?.signal.aborted) failures = 0;
    }
  }

  // A peer with no link or dial in flight while the directory lists a neighbour it wants is
  // isolated: its dials, retries and invitations may all have failed quietly (a half-open
  // invitation socket the host already dropped answers nothing). While isolated it re-reads the
  // directory, which redials every wanted neighbour, and pings its discovery and invitation
  // sockets (a missing pong reopens them): 5 s doubling to 60 s, jittered. A link, a pause or an
  // empty directory ends it.
  const isolatedActive = () => !signal.aborted && peering() && links.size === 0 && opening.size === 0 &&
    lastDirectory.some(peer => wantedSet().has(keyOf(peer)));
  const isolated = scheduler.fallback('isolated', {
    scopes: ['directory'], active: isolatedActive,
    delay: count => jitteredBackoff(count + 1, { minMs: 5_000, maxMs: 60_000 }),
    onFire: () => { markOnce('participation:isolated'); adapter.discovery.probe?.(); },
  });
  function armIsolated() { try { if (!isolated.armed && isolatedActive()) isolated.arm(); } catch { /* before init */ } }

  let observersDone = Promise.resolve();
  // A viewer has no discovery socket to hear the host on, so its host rounds (feed reads,
  // `host-sync.mjs`) run on this bounded poll while it stays a viewer.
  const viewerPoll = scheduler.fallback('viewer', {
    scopes: ['control'], active: () => !signal.aborted && readiness.value.role === 'viewer',
    delay: () => 5_000 + Math.random() * 5_000,
  });
  /** Discovery, invitations and links: this device's part as a `peer`, within the network run. */
  function startPeerLoops() {
    if (!activeRun || peering()) return;
    const ctrl = new AbortController();
    const runSignal = AbortSignal.any([activeRun.signal, ctrl.signal]);
    peerRun = { ctrl, signal: runSignal };
    let watchedBefore = false;
    const notifications = observe('notifications', runSignal, async notification => {
      if (notification.type === 'ready') {
        markOnce('participation:notifications-ready');
        resetAllRetryBackoffs();
        invitationPause?.abort();
        recheckAdvertisement();
        // On a replacement socket a same-revision directory is still worth
        // reconciling if we had no links; the old retry timers just reset and
        // the cached directory may have dropped a stale hint.
        if (watchedBefore && links.size === 0) void refresh(['directory'], 'discovery-reconnected');
        watchedBefore = true;
      }
      try { onNotification?.(notification); } catch {}
      if (notification.type === 'upstream_hint') return;
      deferredNotification = notification;
      evaluateNotification();
    });
    const invitations = observe('invitations', runSignal, async invitation => {
      if (session.isReader(invitation.peer.identity)) void connect(invitation.peer, invitation.token);
      else void refresh().then(() => { if (session.isReader(invitation.peer.identity)) return connect(invitation.peer, invitation.token); });
    });
    observersDone = Promise.allSettled([observersDone, notifications, invitations]).then(() => undefined);
  }
  /** End the peer part: its sockets (the host drops the advertisement with them), dials and links. */
  function stopPeerLoops(reason) {
    advertiseRetry?.cancel(); advertiseRetry = null;
    // The stopped run's requests unwind on its aborted signal; the next run starts its own.
    advertising = undefined; advertiseRenewed = false; advertiseHoldUntil = 0;
    invitationPause = undefined; faults.clear();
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
    for (const controller of opening.values()) controller.abort(new Error(reason));
    opening.clear();
    if (peerRun) {
      const current = peerRun;
      peerRun = null;
      current.ctrl.abort(new Error(reason));
    }
    const closingLinks = [...links.values()];
    links.clear(); descriptions.clear();
    if (closingLinks.length) {
      connectionRevision++;
      changed();
      for (const link of closingLinks) void link.close().catch(() => {});
    }
  }
  /**
   * The one role-change handler (`readiness.role`, which follows membership): a peer runs
   * discovery, invitations and links; a viewer runs none of them and polls its host reads. A
   * promotion re-reads the directory at once; a demotion closes the peer part.
   */
  function applyRole() {
    if (!activeRun) return;
    if (readiness.value.role === 'viewer') {
      stopPeerLoops('PARTICIPATION_VIEWER');
      viewerPoll.arm();
      return;
    }
    viewerPoll.disarm();
    if (peering()) return;
    startPeerLoops();
    void refresh(['directory'], 'peer');
  }
  const stopRole = readiness.subscribe(applyRole, { fields: ['role'] });

  function startNetworkLoops() {
    if (signal.aborted || activeRun) return;
    const ctrl = new AbortController();
    activeRun = { ctrl, signal: AbortSignal.any([signal, ctrl.signal]) };
    hostSync = acquireHostSync(session, peers, { holdMailbox });
    applyRole();
    void refresh();
    armAwaiting(); // admission wake
  }

  // Only on close: a tab networks for as long as it is open (docs/MULTI_TAB.md), so there is no
  // paused state for anything to resume.
  function stopNetworkLoops() {
    awaiting.disarm(); // admission wake
    isolated.disarm();
    viewerPoll.disarm();
    stopPeerLoops('PARTICIPATION_CLOSED');
    hostSync?.release(); hostSync = null;
    if (activeRun) {
      const current = activeRun;
      activeRun = null;
      current.ctrl.abort(new Error('PARTICIPATION_CLOSED'));
    }
  }

  const sessionDiagnostics = typeof session.diagnostics === 'function' ? session.diagnostics.bind(session) : null;
  async function diagnostics() {
    const rows = sessionDiagnostics ? await sessionDiagnostics() : [...links.keys()].map(key => ({ peerId: identityOfKey(key), kind: 'unknown' }));
    return (Array.isArray(rows) ? rows : []).map(row => {
      const key = row && [...descriptions.keys()].find(candidate => identityOfKey(candidate) === row.peerId);
      const route = key && descriptions.get(key);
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
  const controlReplaying = () => readiness.value.control === 'pending-verification';
  const awaiting = scheduler.fallback('awaiting', {
    scopes: ['control', 'admissions'],
    active: () => !signal.aborted && awaitingAdmission(),
    // A provisional control bundle still replaying decides nothing yet; its settling
    // (`control-settled`) resumes the rounds.
    skip: controlReplaying,
    // While it waits on a push, the device also checks that its discovery socket still answers
    // (a ping; a missing pong reopens it, and `ready` re-reads every scope). Only here: an idle
    // admitted page keeps zero traffic and timers.
    onFire: () => adapter.discovery.probe?.(),
  });
  function armAwaiting() { if (!signal.aborted && awaitingAdmission()) awaiting.arm(); }
  // This device just became a reader: its first reader round.
  const stopBecameReader = readiness.on('became-reader', () => {
    awaiting.disarm();
    markOnce('participation:reader');
    if (signal.aborted) return;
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
    // A newly admitted device receives its epoch key through a control change, not
    // a host scope this controller re-reads; adopt the waiting snapshot then.
    if (!snapshotChecked) hydrateOutsideRound('snapshot-released');
    void advertise();
    reconcileLinks();
  });

  startNetworkLoops();

  const closed = new Promise(resolve => {
    let stopping = false;
    const shutdown = () => {
      if (stopping) return; stopping = true; stopAuthority(); stopBecameReader(); stopControlSettled(); stopOwning(); stopRole(); awaiting.release(); viewerPoll.release(); isolated.release();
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
      if (name === 'participation.pendingWork') return pendingWork();
      // A tab's call room links the other joined call members directly (`preferPeers`); `[]` clears.
      if (name === 'participation.preferPeers') {
        const ids = Array.isArray(args?.[0]) ? args[0].filter(id => typeof id === 'string' && /^[0-9a-f]{3904}$/u.test(id)) : [];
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
    get pendingWork() { return pendingWork(); },
    extensions: deliveryExtension,
    signal,
    closed,
    onStatus(listener) { listeners.add(listener); try { listener(status()); } catch {} return () => listeners.delete(listener); },
    diagnostics,
    /** Also link these online readers (at most OVERLAY_LIMITS.links in all), e.g. a call's members. */
    preferPeers,
    reconsiderConnections() {
      resetAllRetryBackoffs();
      adapter.discovery.probe?.();
      return Promise.all([refresh(), promoteRelays()]).then(() => undefined);
    },
    resume() {
      resetAllRetryBackoffs();
      adapter.discovery.probe?.();
      return refresh();
    },
    async close() { stop.abort(new Error('PARTICIPATION_CLOSED')); await closed; },
  });
}
