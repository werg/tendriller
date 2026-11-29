import { createPeerIntroductions } from '../contract/introductions.mjs';
import { openWebSocketConnection } from '@chronolog/peer-session/websocket';
import { readSnapshotBundleHeader } from '@chronolog/peer-session/kernel';
import { acquireHostSync, hostPendingDelivery, onHostPendingDelivery, prefetchMailbox, syncRevisions } from './host-sync.mjs';
import { PEER_TRANSPORT_POLICY } from '../contract/transport-policy.mjs';
import { createHostRevisionTracker } from '../contract/discovery-watch.mjs';
import { markOnce, measure, now as timelineNow, span } from './timeline.mjs';
export { PEER_TRANSPORT_POLICY };
const failureCode = (cause, fallback) => { const code = cause?.code ?? cause?.message; return typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,95}$/.test(code) ? code : fallback; };
// `peers/invite` answers 404 `peer_unavailable` when the peer has no live invitation
// listener (it left): the directory hint is stale, not the route temporarily down.
const staleHint = cause => [cause, cause?.cause].some(value => value?.code === 'peer_unavailable');
const pause = (ms, signal) => new Promise(resolve => {
  const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms); timer.unref?.(); signal.addEventListener('abort', done, { once: true });
  if (signal.aborted) done();
});

/**
 * Resolve once `session.readView()` has captured a view (the first read after a snapshot was
 * adopted), or after `timeoutMs`, or at once when the session's `readView` cannot be observed.
 * Chronolog's `readView` waits for a running materialization; a page's first live-view read
 * arrives over the tab's port a few milliseconds after the adoption's change notice, so a suffix
 * merged before it would make first data wait for the whole suffix fold. The observation is a
 * temporary own `readView` that calls the original and is removed when this resolves.
 */
export function adoptedStateRead(session, { timeoutMs = 250, signal } = {}) {
  const original = session?.readView;
  if (typeof original !== 'function' || timeoutMs <= 0 || signal?.aborted) return Promise.resolve(false);
  const hadOwn = Object.hasOwn(session, 'readView');
  return new Promise(resolve => {
    let done = false, timer;
    const finish = read => {
      if (done) return; done = true;
      clearTimeout(timer); signal?.removeEventListener('abort', aborted);
      try { if (session.readView === observed) { if (hadOwn) session.readView = original; else delete session.readView; } } catch {}
      resolve(read);
    };
    const aborted = () => finish(false);
    function observed(...args) {
      const read = original.apply(this ?? session, args);
      Promise.resolve(read).then(() => finish(true), () => finish(false));
      return read;
    }
    try { Object.defineProperty(session, 'readView', { value: observed, configurable: true, writable: true }); }
    catch { resolve(false); return; }
    timer = setTimeout(() => finish(false), timeoutMs);
    signal?.addEventListener('abort', aborted, { once: true });
  });
}

/**
 * Hold `session.readView()` calls until the returned `release()` runs (which also restores the
 * session's own method), so a read waits for state that is about to arrive instead of rendering
 * what it replaces. Without an observable `readView`, `release` does nothing.
 */
function holdReadView(session) {
  const original = session?.readView;
  if (typeof original !== 'function') return () => {};
  const hadOwn = Object.hasOwn(session, 'readView');
  let open;
  const until = new Promise(resolve => { open = resolve; });
  async function held(...args) { await until; return original.apply(this ?? session, args); }
  try { Object.defineProperty(session, 'readView', { value: held, configurable: true, writable: true }); }
  catch { return () => {}; }
  return () => {
    try { if (session.readView === held) { if (hadOwn) session.readView = original; else delete session.readView; } } catch {}
    open();
  };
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
  // How long an adopted snapshot waits for the first read of it (a live view's `readView`, over
  // the tab's port) before the prefetched suffix folds; see `adoptedStateRead`.
  firstReadWaitMs = 250,
} = {}) {
  if (!Number.isSafeInteger(firstReadWaitMs) || firstReadWaitMs < 0 || firstReadWaitMs > 5_000) throw TypeError('firstReadWaitMs must be a bounded integer');
  if (!Number.isSafeInteger(upgradeCooldownMs) || upgradeCooldownMs < 0 || upgradeCooldownMs > 600_000) throw TypeError('upgradeCooldownMs must be a bounded integer');
  if (!Number.isSafeInteger(passiveDialDelayMs) || passiveDialDelayMs < 0 || passiveDialDelayMs > 30_000) throw TypeError('passiveDialDelayMs must be a bounded integer');
  if (!Number.isSafeInteger(stableLinkMs) || stableLinkMs < 0 || stableLinkMs > 600_000) throw TypeError('stableLinkMs must be a bounded integer');
  if (typeof session?.connectPeer !== 'function' || typeof session.device?.storageId !== 'string' || !session.device.storageId || typeof openDirectConnection !== 'function') throw TypeError('Provide an owned operation-set session and RTC adapter');

  const stop = new AbortController(), signal = AbortSignal.any([stop.signal, session.signal]);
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
  let error = null, advertising, refreshing, dirty = false, retry, globalRetryCount = 0, connectionRevision = 0;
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
    globalRetryCount = 0;
    peerRetryCounts.clear();
    clearTimeout(retry);
    retry = undefined;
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

  /** One shared retry: 1 s doubling to 30 s, never sooner than the host's Retry-After on `cause`. */
  function scheduleRetry(cause) {
    if (retry || signal.aborted || !networkActive) return;
    const backoff = Math.min(30_000, 1000 * 2 ** Math.min(globalRetryCount++, 5));
    const after = Number(cause?.retryAfterMs);
    retry = setTimeout(() => {
      retry = undefined;
      if (!networkActive || signal.aborted) return;
      void advertise();
      void refresh();
    }, Number.isFinite(after) && after > 0 ? Math.max(backoff, Math.min(after, 300_000)) : backoff);
    retry.unref?.();
  }

  // `advertising` and `refreshing` belong to one network run: a pause drops them
  // (`stopNetworkLoops`), so a run that resumes while a paused run's request is still unwinding
  // starts its own instead of joining one whose signal is already aborted.
  function advertise() {
    if (signal.aborted || !networkActive || advertising) return advertising;
    const runSignal = activeRun?.signal ?? signal;
    const pass = advertising = adapter.discovery.advertise({ identity: session.identity.publicKey, storageId: session.device.storageId }, { signal: runSignal }).then(() => {
      globalRetryCount = 0;
      if (error?.startsWith('advertise:')) { error = null; changed(); }
    }, cause => {
      if (!runSignal.aborted) { error = `advertise:${failureCode(cause, 'advertisement_unavailable')}`; changed(); scheduleRetry(); }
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
    if (opening.has(peer.identity) && invitation === undefined || links.size + opening.size >= 16) return;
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

  // `lastSnapshotOpCount` is the history the host's snapshot is known to cover. It starts unknown;
  // the first completed host sync sets it to what this device then holds (that history is the
  // host's already), so a boot or reload never re-uploads it. Only 25 operations this session
  // authored or received since then make an upload worthwhile.
  let snapshotChecked = false, lastSnapshotOpCount = null, snapshotUploading = false;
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
  function settleSnapshot(count) {
    const held = holdMailbox();
    snapshotChecked = true; snapshotWaiting = false; snapshotPrefetch = null;
    if (count !== undefined) lastSnapshotOpCount = count;
    return held;
  }
  // A device-store marker that this replica rests on a provisional snapshot it adopted: set at
  // adoption, cleared once a session that adopted it sees it verified or discarded (or a
  // re-adoption is refused). Read only at the first hydration of a session.
  const PROVISIONAL_KEY = `tendriller/participation/provisional-snapshot/${session.logId}`;
  const store = session.device?.store;
  let provisionalHeld = false;
  async function provisionalMarked() {
    try { return typeof store?.get === 'function' && (await store.get(PROVISIONAL_KEY))?.byteLength > 0; } catch { return false; }
  }
  let markWrites = Promise.resolve();
  function markProvisional(on) {
    provisionalHeld = on;
    if (typeof store?.put !== 'function') return;
    // Chained, so a clear never lands before the set it follows.
    markWrites = markWrites.then(() => on ? store.put(PROVISIONAL_KEY, Uint8Array.of(1)) : store.delete?.(PROVISIONAL_KEY)).catch(() => {});
  }
  // On a warm boot, reads wait (at most READOPT_HOLD_MS) until it is known whether this replica
  // re-adopts a provisional snapshot: otherwise the first read renders only the suffix it kept.
  // A page paints its saved live-view copy meanwhile. Released at once when there is no marker.
  const READOPT_HOLD_MS = 3_000;
  let releaseReads = () => {};
  if (networkActive && typeof session.wantsSnapshotBootstrap === 'function' && !session.wantsSnapshotBootstrap() &&
    session.snapshotProvisional !== true && typeof store?.get === 'function') {
    const release = holdReadView(session);
    const timer = setTimeout(() => releaseReads(), READOPT_HOLD_MS);
    releaseReads = () => { clearTimeout(timer); releaseReads = () => {}; release(); };
    void provisionalMarked().then(marked => { if (!marked || !networkActive) releaseReads(); });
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
    let released = false, readopt = false;
    try {
      // A reload during the first visit, before the adopted snapshot was verified: the replica
      // kept only the envelopes newer than it (unverified state is never persisted), so it
      // re-adopts the host's snapshot instead of showing only that suffix until a full replay.
      readopt = !session.wantsSnapshotBootstrap() && !session.snapshotProvisional && await provisionalMarked();
      if (readopt) markOnce('participation:snapshot-readopt');
      if (!readopt && !session.wantsSnapshotBootstrap()) { released = settleSnapshot(); }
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
          if (adopted && isPrivate) {
            const header = await readSnapshotBundleHeader(fetched.bytes, session.logId).catch(() => null);
            if (header?.envelopes?.ids?.length) hostSync?.coverMailbox(header.envelopes.ids);
          }
          if (adopted) markOnce('participation:snapshot-adopted', { provisional: session.snapshotProvisional === true });
          if (adopted && session.snapshotProvisional === true) { markProvisional(true); readopt = false; }
          releaseReads();
          // The envelopes prefetched while waiting: what the snapshot does not cover. A read
          // waits for a running materialization, so the views read the adopted state first
          // (`adoptedStateRead`); folding the suffix first would hold first data behind it.
          const buffered = await mailboxPrefetch;
          mailboxPrefetch = null;
          if (adopted && buffered?.envelopes > 0) await adoptedStateRead(session, { timeoutMs: firstReadWaitMs, signal });
          await buffered?.merge(session).catch(() => {});
          released = settleSnapshot();
        }
      }
    } catch { released = settleSnapshot(); }
    // A re-adoption that did not happen (no bundle, refused, already verified) is not retried.
    if (readopt && snapshotChecked) markProvisional(false);
    if (snapshotChecked) releaseReads();
    // The mailbox scope was held: fetch what is newer than the snapshot (joins a running sync).
    if (released) void synchronizeHost();
  }

  function maybeUploadSnapshot() {
    if (snapshotUploading || signal.aborted || !networkActive) return;
    if (typeof peers.uploadSnapshot !== 'function' || typeof session.exportMaterializedSnapshot !== 'function') return;
    if (session.status?.canAuthor === false) return;
    snapshotUploading = true;
    void (async () => {
      try {
        const facts = await session.exportFacts();
        const isPrivate = session.genesis?.privateLog !== false;
        const opCount = isPrivate ? (facts.encryptedEnvelopes?.length ?? 0) : (facts.publicOps?.length ?? 0);
        if (lastSnapshotOpCount === null) { lastSnapshotOpCount = opCount; return; }
        if (opCount < 10 || opCount - lastSnapshotOpCount < 25) return;
        const bundle = await session.exportMaterializedSnapshot();
        if (!bundle || bundle.byteLength === 0 || bundle.byteLength > 15 * 1024 * 1024) return;
        const res = await peers.uploadSnapshot(bundle, { signal }).catch(() => null);
        // A host already holding a snapshot with more operations covers this one too.
        if (res?.stored || res?.reason === 'stale') lastSnapshotOpCount = opCount;
      } catch {}
    })().finally(() => { snapshotUploading = false; });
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
    if (typeof peers.uploadControlSnapshot !== 'function' || typeof session.exportControlSnapshot !== 'function' || typeof session.factIds !== 'function') return;
    const held = session.factIds('public').size;
    if (controlSnapshotMark === null) { controlSnapshotMark = held; return; }
    if (held - controlSnapshotMark < CONTROL_SNAPSHOT_STEP) return;
    if (!session.isReader(session.identity.publicKey) || session.status?.controlSnapshot === 'provisional') return;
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
  let pendingScopes = new Set();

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
   * Reconcile with the host over sync-v3; every failure while this controller owns the network
   * (including a link that closed) retries with the discovery backoff.
   */
  async function synchronizeHost() {
    const link = networkActive && !signal.aborted ? liveHostSync() : null;
    if (!link) return;
    try {
      const result = await span('participation:host-sync', () => link.synchronize());
      const seen = syncRevisions(result);
      if (typeof seen.control === 'string') revisions.observe('control', seen.control);
      if (typeof seen.mailbox === 'string') revisions.observe('mailbox', seen.mailbox);
    } catch (cause) {
      if (!signal.aborted && networkActive) scheduleRetry(cause);
    }
  }

  async function readDirectory(runSignal) {
    const directory = await span('participation:directory', () => adapter.discovery.readDirectory({ signal: runSignal }));
    revisions.observe('directory', directory.revision);
    lastDirectory = directory.peers;
    for (const peer of directory.peers) if (session.isReader(peer.identity)) void connect(peer);
    if (error?.startsWith('discovery:')) error = null;
  }

  // Only scopes the host changed since this session last read them cost a request.
  // A notification arriving during a pass (e.g. the first ready while the boot
  // refresh is in flight) is judged against that pass's response revisions.
  let deferredNotification;
  function evaluateNotification() {
    if (refreshing || !deferredNotification) return;
    const notification = deferredNotification;
    deferredNotification = undefined;
    const stale = revisions.stale(notification, ALL_SCOPES);
    if (stale.length) void refresh(stale);
  }

  /** Re-read the given host scopes (default all). Concurrent calls coalesce into the running pass. */
  async function refresh(scopes = ALL_SCOPES) {
    if (!networkActive || signal.aborted) return;
    for (const scope of scopes) pendingScopes.add(scope);
    dirty = true;
    if (refreshing) return refreshing;
    const runSignal = activeRun?.signal ?? signal;
    const pass = refreshing = (async () => {
      while (dirty && !runSignal.aborted && networkActive) {
        dirty = false;
        const want = pendingScopes;
        pendingScopes = new Set();
        try {
          // Peer discovery and connection never wait behind host sync or the snapshot;
          // the snapshot check precedes the sync so held mailbox facts follow it.
          await Promise.all([
            (async () => {
              if (want.has('control') || want.has('mailbox')) {
                await maybeHydrateFromSnapshot();
                await synchronizeHost();
                maybeUploadSnapshot();
                maybeUploadControlSnapshot();
              }
            })(),
            want.has('directory') ? readDirectory(runSignal) : undefined,
          ]);
        } catch (cause) { if (!runSignal.aborted) { error = `discovery:${failureCode(cause, 'discovery_unavailable')}`; scheduleRetry(cause); } }
        changed();
      }
    })().finally(() => {
      if (refreshing !== pass) return;
      refreshing = undefined;
      evaluateNotification();
    });
    return pass;
  }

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
      if (!runSignal.aborted) {
        scheduleRetry();
        await pause(Math.min(30_000, 1000 * 2 ** Math.min(failures++, 5)), runSignal);
      }
    }
  }

  let observersDone = Promise.resolve();
  function startNetworkLoops() {
    if (signal.aborted || activeRun) return;
    const ctrl = new AbortController();
    const runSignal = AbortSignal.any([signal, ctrl.signal]);
    activeRun = { ctrl, signal: runSignal };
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
    const invitations = observe('invitations', runSignal, async invitation => {
      if (session.isReader(invitation.peer.identity)) void connect(invitation.peer, invitation.token);
      else void refresh().then(() => { if (session.isReader(invitation.peer.identity)) return connect(invitation.peer, invitation.token); });
    });
    observersDone = Promise.allSettled([notifications, invitations]).then(() => undefined);
    void refresh();
  }

  function stopNetworkLoops() {
    // Without the network there is no re-adoption to wait for.
    releaseReads();
    clearTimeout(retry); retry = undefined;
    hostSync?.release(); hostSync = null;
    // The paused run's requests unwind on its aborted signal; the next run starts its own.
    advertising = undefined; refreshing = undefined; dirty = false; pendingScopes = new Set();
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

  const stopAuthority = session.onChange(() => {
    // The adopted snapshot was verified (or discarded and re-derived): a reload needs no re-adoption.
    if (provisionalHeld && session.snapshotProvisional !== true) markProvisional(false);
    opsSinceGc += 1;
    if (opsSinceGc >= 200) void maybeCollectGarbage();
    if (!networkActive) return;
    // A newly admitted device receives its epoch key through a control change, not
    // a host scope this controller re-reads; adopt the waiting snapshot then.
    if (!snapshotChecked) void maybeHydrateFromSnapshot();
    void advertise();
    for (const peer of lastDirectory) if (session.isReader(peer.identity)) void connect(peer);
  });

  if (networkActive) startNetworkLoops();

  const closed = new Promise(resolve => {
    let stopping = false;
    const shutdown = () => {
      if (stopping) return; stopping = true; stopAuthority();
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
