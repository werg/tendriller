import { createPeerIntroductions } from '../contract/introductions.mjs';
import { decodeRecord, HTTP_SYNC_SOURCE } from '@chronolog/peer-session';
import { openWebSocketConnection } from '@chronolog/peer-session/websocket';
import { readSnapshotBundleHeader } from '@chronolog/peer-session/kernel';
import { acquireHostSync, hostPendingDelivery, onHostPendingDelivery, prefetchMailbox, syncRevisions } from './host-sync.mjs';
import { PEER_TRANSPORT_POLICY } from '../contract/transport-policy.mjs';
import { createHostRevisionTracker } from '../contract/discovery-watch.mjs';
import { markOnce, measure, now as timelineNow, span } from './timeline.mjs';
import { createCheckpointWriter, detectWriterKind } from './checkpoint-writer.mjs';
import { snapshotTrustOf } from './admission.mjs';
import { readinessOf, reads } from './readiness.mjs';
import { backoffDelay, schedulerOf } from './sync-scheduler.mjs';
export { PEER_TRANSPORT_POLICY };

/** HyParView-lite mesh limits: keep full mesh <= 12 peers; above that pick random-k + anchors and reserve inbound slots. */
export const MESH_LIMITS = Object.freeze({
  fullMeshThreshold: 12,
  maxOutbound: 8,
  maxTotal: 16,
  anchorCount: 2,
  directorySample: 24,
});

function fisherYates(items, random = Math.random) {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Select which directory peers to dial:
 * - Small groups (<= `fullMeshThreshold` peers): returns all eligible peers (full mesh).
 * - Larger groups: picks up to `anchorCount` random anchor peers (e.g. administrators) plus
 *   a Fisher-Yates random sample of remaining peers to fill `maxOutbound` slots, preventing
 *   every device from piling onto the oldest 16 entries in list order.
 */
export function selectMeshPeers(peers, {
  selfId = '',
  connected = new Set(),
  isAnchor = () => false,
  fullMeshThreshold = MESH_LIMITS.fullMeshThreshold,
  maxOutbound = MESH_LIMITS.maxOutbound,
  anchorCount = MESH_LIMITS.anchorCount,
  random = Math.random,
} = {}) {
  const eligible = peers.filter(peer => peer && peer.identity !== selfId && !connected.has(peer.identity));
  if (peers.length <= fullMeshThreshold) return eligible;
  const slots = Math.max(0, maxOutbound - connected.size);
  if (slots === 0 || eligible.length <= slots) return eligible.slice(0, slots);
  const anchors = fisherYates(eligible.filter(peer => isAnchor(peer.identity)), random);
  const others = fisherYates(eligible.filter(peer => !isAnchor(peer.identity)), random);
  const picked = [];
  for (const peer of anchors) {
    if (picked.length >= Math.min(anchorCount, slots)) break;
    picked.push(peer);
  }
  for (const peer of others) {
    if (picked.length >= slots) break;
    picked.push(peer);
  }
  if (picked.length < slots) {
    for (const peer of anchors.slice(picked.length)) {
      if (picked.length >= slots) break;
      if (!picked.includes(peer)) picked.push(peer);
    }
  }
  return picked;
}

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
const pause = (ms, signal) => new Promise(resolve => {
  const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms); timer.unref?.(); signal.addEventListener('abort', done, { once: true });
  if (signal.aborted) done();
});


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

  function cancelPassiveFallback(peerId) {
    const timer = passiveFallbacks.get(peerId);
    if (timer !== undefined) { clearTimeout(timer); passiveFallbacks.delete(peerId); }
  }
  function clearPeerRetry(peerId) {
    const timer = peerRetryTimers.get(peerId);
    if (timer !== undefined) { clearTimeout(timer); peerRetryTimers.delete(peerId); }
  }
  function resetAllRetryBackoffs() {
    peerRetryCounts.clear();
    advertiseFailures = 0;
    scheduler.resetBackoff();
    for (const timer of peerRetryTimers.values()) clearTimeout(timer);
    peerRetryTimers.clear();
  }
  function schedulePeerRetry(peer) {
    if (signal.aborted || !networkActive || peerRetryTimers.has(peer.identity) || links.has(peer.identity) || opening.has(peer.identity)) return;
    const count = peerRetryCounts.get(peer.identity) ?? 0;
    peerRetryCounts.set(peer.identity, count + 1);
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(count, 5));
    const timer = setTimeout(() => {
      peerRetryTimers.delete(peer.identity);
      if (signal.aborted || !networkActive || links.has(peer.identity) || opening.has(peer.identity)) return;
      if (session.isReader(peer.identity)) void connect(peer);
    }, delay);
    timer.unref?.();
    peerRetryTimers.set(peer.identity, timer);
  }
  function schedulePassiveFallback(peer) {
    if (signal.aborted || !networkActive || passiveDialDelayMs === 0 || passiveFallbacks.has(peer.identity) || links.has(peer.identity) || opening.has(peer.identity)) return;
    markOnce('participation:passive-wait', { delayMs: passiveDialDelayMs });
    const timer = setTimeout(() => {
      passiveFallbacks.delete(peer.identity);
      if (signal.aborted || !networkActive || links.has(peer.identity) || opening.has(peer.identity) || !session.isReader(peer.identity)) return;
      void connect(peer, undefined, false, true);
    }, passiveDialDelayMs);
    timer.unref?.();
    passiveFallbacks.set(peer.identity, timer);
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
      const at = Date.now() + backoffDelay(++advertiseFailures, cause?.retryAfterMs);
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
    // Reserve inbound slots (12..16) so saturated peers do not drop incoming invitations.
    const linkCap = invitation === undefined && !promote ? Math.min(12, MESH_LIMITS.maxTotal) : MESH_LIMITS.maxTotal;
    if (opening.has(peer.identity) && invitation === undefined || links.size + opening.size >= linkCap) return;
    if (upgrade ? !links.has(peer.identity) || promote && descriptions.get(peer.identity)?.kind !== 'relay' : links.has(peer.identity)) return;
    if (invitation === undefined && !promote && !fallbackDial && session.identity.publicKey > peer.identity) {
      schedulePassiveFallback(peer);
      return;
    }
    cancelPassiveFallback(peer.identity);
    clearPeerRetry(peer.identity);
    const controller = new AbortController(), connectionSignal = AbortSignal.any([runSignal, controller.signal]);
    opening.set(peer.identity, controller); introduced.set(peer.identity, invitation?.channel); changed();
    let connection, route, shouldRetryPeer = false;
    const dialStartedAt = timelineNow();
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
        if (links.get(peer.identity) === link) { links.delete(peer.identity); descriptions.delete(peer.identity); connectionRevision++; }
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
          clearPeerRetry(peer.identity); peerRetryCounts.delete(peer.identity);
          lastDirectory = lastDirectory.filter(entry => entry.identity !== peer.identity);
        } else shouldRetryPeer = true;
      }
    } finally {
      if (opening.get(peer.identity) === controller) opening.delete(peer.identity);
      changed();
      if (shouldRetryPeer) schedulePeerRetry(peer);
    }
  }

  const promoted = new Map();
  function promoteRelays() {
    if (signal.aborted || !networkActive) return Promise.resolve();
    const now = Date.now();
    for (const peerId of promoted.keys()) if (!links.has(peerId)) promoted.delete(peerId);
    const work = [...links.keys()].filter(peerId => descriptions.get(peerId)?.kind === 'relay' && !opening.has(peerId) &&
      now - (promoted.get(peerId) ?? -Infinity) >= upgradeCooldownMs);
    for (const peerId of work) promoted.set(peerId, now);
    return Promise.allSettled(work.map(peerId => connect({ identity: peerId, route: null }, undefined, true))).then(() => undefined);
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
      setTimer: (fn, delay) => scheduler.dirty('checkpoint', { at: Date.now() + delay, reason: 'checkpoint-writer', task: fn }),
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
    const now = Date.now();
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
      return { control: { converged: true, pulled: 0 }, mailbox: null };
    }
    let pulled = 0;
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
    const publicOps = [];
    if (Array.isArray(feed.controlOps)) {
      for (const b64 of feed.controlOps) {
        if (typeof b64 === 'string') publicOps.push(base64ToBytes(b64));
      }
    }
    if (Array.isArray(feed.packs) && typeof peers.fetchPublicPack === 'function') {
      for (const pack of feed.packs) {
        if (!pack?.hash || seenPublicPacks.has(pack.hash)) continue;
        const rawPack = await peers.fetchPublicPack(pack.hash, { signal: runSignal }).catch(() => null);
        if (!rawPack) continue;
        try {
          const decoded = decodeRecord(rawPack);
          if (Array.isArray(decoded?.ops)) {
            for (const op of decoded.ops) if (op instanceof Uint8Array) publicOps.push(op);
          }
          seenPublicPacks.add(pack.hash);
        } catch {}
      }
    }
    if (Array.isArray(feed.tailOps)) {
      for (const b64 of feed.tailOps) {
        if (typeof b64 === 'string') publicOps.push(base64ToBytes(b64));
      }
    }
    if (publicOps.length > 0) {
      await session.mergeFacts({ publicOps, encryptedEnvelopes: [], casNodes: [], retentions: [], evidence: [] }, { source: HTTP_SYNC_SOURCE });
      pulled = publicOps.length;
    }
    if (typeof feed.tailSeq === 'number' && feed.tailSeq > lastPublicSeq) lastPublicSeq = feed.tailSeq;
    if (typeof feed.controlRevision === 'string') {
      lastPublicControlRev = feed.controlRevision;
      revisions.observe('control', feed.controlRevision);
    }
    if (typeof feed.mailboxRevision === 'string') revisions.observe('mailbox', feed.mailboxRevision);
    if (feed.etag) lastPublicEtag = feed.etag;
    return { control: { converged: true, pulled, meta: { controlRevision: feed.controlRevision, mailboxRevision: feed.mailboxRevision } }, mailbox: null };
  }

  async function synchronizeHost(ctx, { critical = false } = {}) {
    if (isPassivePublicViewer() && typeof peers.fetchPublicFeed === 'function') {
      const feedRes = await pullPublicFeed(activeRun?.signal ?? signal);
      if (feedRes) return feedRes;
    }
    const shared = sharedWith(ctx);
    const result = await (shared ? shared.once('host-round', () => hostRound({ critical })) : hostRound({ critical }));
    if (!result) return null;
    checkpoints?.observe(result?.mailbox?.meta ?? result?.control?.meta);
    const seen = syncRevisions(result);
    if (typeof seen.control === 'string') revisions.observe('control', seen.control);
    if (typeof seen.mailbox === 'string') revisions.observe('mailbox', seen.mailbox);
    return result;
  }

  function dialFromDirectory(peersList) {
    if (isPassivePublicViewer()) return;
    const readable = peersList.filter(peer => session.isReader(peer.identity));
    const connected = new Set([...links.keys(), ...opening.keys()]);
    const targets = selectMeshPeers(readable, {
      selfId: session.identity.publicKey,
      connected,
      isAnchor: id => session.isAdministrator?.(id) === true,
    });
    for (const peer of targets) void connect(peer);
  }

  async function readDirectory(runSignal) {
    if (isPassivePublicViewer()) return;
    const directory = await span('participation:directory', () => adapter.discovery.readDirectory({ signal: runSignal, sample: MESH_LIMITS.directorySample }));
    revisions.observe('directory', directory.revision);
    lastDirectory = directory.peers;
    dialFromDirectory(directory.peers);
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
      if (!runSignal.aborted) await pause(Math.min(30_000, 1000 * 2 ** Math.min(failures++, 5)), runSignal);
    }
  }

  let observersDone = Promise.resolve();
  let invitationsStarted = false;
  function ensureInvitationsLoop(runSignal) {
    if (invitationsStarted || isPassivePublicViewer() || runSignal.aborted) return;
    invitationsStarted = true;
    const invitations = observe('invitations', runSignal, async invitation => {
      if (session.isReader(invitation.peer.identity)) void connect(invitation.peer, invitation.token);
      else void refresh().then(() => { if (session.isReader(invitation.peer.identity)) return connect(invitation.peer, invitation.token); });
    });
    observersDone = Promise.allSettled([observersDone, invitations]).then(() => undefined);
  }
  function startNetworkLoops() {
    if (signal.aborted || activeRun) return;
    const ctrl = new AbortController();
    const runSignal = AbortSignal.any([signal, ctrl.signal]);
    activeRun = { ctrl, signal: runSignal };
    invitationsStarted = false;
    hostSync = acquireHostSync(session, peers, { holdMailbox });
    const notifications = observe('notifications', runSignal, async notification => {
      if (notification.type === 'ready') {
        markOnce('participation:notifications-ready');
        resetAllRetryBackoffs();
        void advertise();
      }
      try { onNotification?.(notification); } catch {}
      deferredNotification = notification;
      evaluateNotification();
    });
    observersDone = Promise.allSettled([notifications]).then(() => undefined);
    ensureInvitationsLoop(runSignal);
    void refresh();
    armAwaiting(); // admission wake
  }

  function stopNetworkLoops() {
    awaiting.disarm(); // admission wake
    advertiseRetry?.cancel(); advertiseRetry = null;
    hostSync?.release(); hostSync = null;
    // The paused run's requests unwind on its aborted signal; the next run starts its own.
    advertising = undefined;
    for (const timer of passiveFallbacks.values()) clearTimeout(timer);
    passiveFallbacks.clear();
    for (const timer of peerRetryTimers.values()) clearTimeout(timer);
    peerRetryTimers.clear();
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
    for (const peer of lastDirectory) if (session.isReader(peer.identity)) void connect(peer);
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
    if (activeRun && !invitationsStarted && !isPassivePublicViewer()) ensureInvitationsLoop(activeRun.signal);
    void advertise();
    dialFromDirectory(lastDirectory);
  });

  if (networkActive) startNetworkLoops();

  const closed = new Promise(resolve => {
    let stopping = false;
    const shutdown = () => {
      if (stopping) return; stopping = true; stopAuthority(); stopBecameReader(); stopControlSettled(); stopOwning(); awaiting.release();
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

  const deliveryExtension = Object.freeze({
    async call(name) {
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
