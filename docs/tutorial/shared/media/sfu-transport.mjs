// The call room's SFU transport: Cloudflare Realtime, through the page host's SFU control plane
// (`_tendril/peers/sfu/*`, available only where the deployment has CF_REALTIME_* credentials and
// the owner's plan includes group video; `peers/ice` says so as `sfuAvailable`).
//
// A call starts as a direct mesh over the page's peer links (media/call-room.mjs). The room moves
// to this transport past MESH_VIDEO_SENDERS video senders, or when a direct link failed even with
// TURN, if the SFU is available. Then each participant holds one RTCPeerConnection to the SFU
// (configured by the page's ICE policy), publishes its tracks once, and pulls the tracks the
// others published. Who published what travels in the page's presence: the `call` section's
// `sfu: { session, tracks }` (helpers/presence.mjs `callParticipants`), never a separate signal.
//
// The transport presents the same per-peer handles as the direct mesh (`media.addTrack`,
// `media.onTrack`), so the room's track logic does not change; adding a track for several peers
// publishes it once.

export const SFU_USAGE_REPORT_MS = 15_000;
const TRACK_NAME_MAX = 120;

/** `api(path, { method, body })` for the page host's SFU control plane, over `fetch`. */
export function pageSfuApi(base = globalThis.window?.tendril?.base ?? './', doFetch = globalThis.fetch.bind(globalThis)) {
  return async (path, { method = 'POST', body } = {}) => {
    const res = await doFetch(new URL(`_tendril/peers/sfu/${path}`, new URL(base, globalThis.location?.href ?? 'http://localhost/')).href, {
      method, credentials: 'same-origin',
      ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw Object.assign(Error(data?.error?.message || `The page host's SFU answered ${res.status}`),
        { status: res.status, code: data?.error?.code || 'sfu_error' });
    }
    return data;
  };
}

/**
 * `api` is the page host's SFU control plane (`pageSfuApi()`); `iceConfiguration()` the page's ICE
 * policy (`attachment.rtc.iceConfiguration`); `selfKey` this device's key. `onUsageLimit(answer)`
 * is called when the host says the owner's media allowance is used up (the room then goes back to
 * the mesh). `createPeerConnection` defaults to the browser's.
 */
export function createSfuTransport({
  api, iceConfiguration, callId = 'main', selfKey,
  onUsageLimit, onAnnounce,
  createPeerConnection = configuration => new globalThis.RTCPeerConnection(configuration),
  usageEveryMs = SFU_USAGE_REPORT_MS,
} = {}) {
  if (typeof api !== 'function' || typeof iceConfiguration !== 'function' || typeof selfKey !== 'string') throw TypeError('createSfuTransport needs api, iceConfiguration and selfKey');
  let pc = null, sessionId = null, opening = null, disposed = false, usageTimer = null, lastBytes = 0;
  let queue = Promise.resolve();
  const serial = fn => { const next = queue.then(fn, fn); queue = next.then(() => {}, () => {}); return next; };
  const published = new Map(); // track -> { name, transceiver }
  const senders = new Map(); // track -> Set of the room's senders (one per participant it is sent to)
  const remotes = new Map(); // peerId -> { handle, session, pulled: Map<trackName, mid>, listeners: Set }
  const byMid = new Map(); // mid -> peerId
  const peerListeners = new Set();
  const announcement = () => sessionId ? { session: sessionId, tracks: [...published.values()].map(item => item.name) } : null;
  const announce = () => { try { onAnnounce?.(announcement()); } catch { /* The room's */ } };

  const open = () => opening ??= (async () => {
    const configuration = await iceConfiguration();
    pc = createPeerConnection({ ...configuration, bundlePolicy: 'max-bundle' });
    pc.addEventListener('track', event => {
      const peerId = byMid.get(event.transceiver?.mid);
      const remote = peerId && remotes.get(peerId);
      if (!remote) return;
      for (const listener of remote.listeners) { try { listener({ track: event.track, streams: event.streams }); } catch { /* A listener's */ } }
    });
    const created = await api('sessions', { body: { callId, peerId: selfKey } });
    if (disposed) throw Error('SFU_TRANSPORT_CLOSED');
    sessionId = created.sessionId;
    usageTimer = setInterval(() => { void reportUsage(); }, usageEveryMs);
    usageTimer.unref?.();
    return sessionId;
  })();

  const publish = track => serial(async () => {
    if (disposed || published.has(track) || !senders.has(track)) return;
    await open();
    const transceiver = pc.addTransceiver(track, { direction: 'sendonly' });
    const name = `${callId}.${selfKey.slice(0, 16)}.${track.kind}.${String(track.id).slice(0, 12)}`.slice(0, TRACK_NAME_MAX);
    published.set(track, { name, transceiver });
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const answer = await api('tracks', { body: { sessionId, sessionDescription: { type: offer.type, sdp: offer.sdp },
      tracks: [{ location: 'local', mid: transceiver.mid, trackName: name }] } });
    if (answer?.sessionDescription) await pc.setRemoteDescription(answer.sessionDescription);
    announce();
  });

  const unpublish = track => serial(async () => {
    const item = published.get(track);
    if (!item || !pc) return;
    published.delete(track);
    try { item.transceiver.direction = 'inactive'; } catch { /* Already stopped */ }
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const answer = await api('close', { method: 'PUT', body: { sessionId, endSession: false, tracks: [{ mid: item.transceiver.mid }],
      sessionDescription: { type: offer.type, sdp: offer.sdp } } }).catch(() => null);
    if (answer?.sessionDescription) await pc.setRemoteDescription(answer.sessionDescription);
    announce();
  });

  const pull = (peerId, wanted) => serial(async () => {
    const remote = remotes.get(peerId);
    if (disposed || !remote) return;
    const fresh = wanted.tracks.filter(name => !remote.pulled.has(name));
    if (!fresh.length) return;
    await open();
    const answer = await api('tracks', { body: { sessionId, tracks: fresh.map(trackName => ({ location: 'remote', sessionId: wanted.session, trackName })) } });
    for (const track of answer?.tracks ?? []) if (track.mid && track.trackName) { remote.pulled.set(track.trackName, track.mid); byMid.set(track.mid, peerId); }
    if (answer?.requiresImmediateRenegotiation && answer.sessionDescription) {
      await pc.setRemoteDescription(answer.sessionDescription);
      const local = await pc.createAnswer();
      await pc.setLocalDescription(local);
      await api('renegotiate', { method: 'PUT', body: { sessionId, sessionDescription: { type: local.type, sdp: local.sdp } } });
    }
  });

  async function reportUsage() {
    if (disposed || !pc || !sessionId || typeof pc.getStats !== 'function') return;
    try {
      let bytes = 0;
      for (const report of (await pc.getStats()).values()) if (report.type === 'inbound-rtp' && typeof report.bytesReceived === 'number') bytes += report.bytesReceived;
      const delta = Math.max(0, bytes - lastBytes);
      lastBytes = Math.max(lastBytes, bytes);
      if (!delta) return;
      const answer = await api('usage', { body: { sessionId, bytesReceivedDelta: delta } });
      if (answer?.continueSfu === false) onUsageLimit?.(answer);
    } catch (error) {
      if (error?.status === 429 || error?.status === 402) onUsageLimit?.(error);
    }
  }

  const handleFor = peerId => {
    let remote = remotes.get(peerId);
    if (remote) return remote.handle;
    remote = { session: null, pulled: new Map(), listeners: new Set() };
    remote.handle = Object.freeze({
      peerId, transportKind: 'sfu',
      media: Object.freeze({
        available: true,
        addTrack(track) {
          const sender = { track };
          if (!senders.has(track)) senders.set(track, new Set());
          senders.get(track).add(sender);
          void publish(track).catch(() => {});
          return sender;
        },
        removeTrack(sender) {
          const set = senders.get(sender?.track);
          if (!set?.delete(sender)) return;
          // Published once for everyone: withdrawn when no participant is sent it any more
          if (!set.size) { senders.delete(sender.track); void unpublish(sender.track).catch(() => {}); }
        },
        onTrack(listener) { remote.listeners.add(listener); return () => remote.listeners.delete(listener); },
      }),
      streams: Object.freeze({ available: false }),
    });
    remotes.set(peerId, remote);
    return remote.handle;
  };

  return Object.freeze({
    kind: 'sfu',
    peers: () => [...remotes.values()].filter(remote => remote.session).map(remote => remote.handle),
    getPeer: peerId => remotes.get(peerId)?.session ? remotes.get(peerId).handle : undefined,
    onPeer(listener) { peerListeners.add(listener); return () => peerListeners.delete(listener); },
    /** This device's SFU session and published track names, for its presence (`call.sfu`). */
    announcement,
    /** Open the SFU session (before any track is published, so the presence can name it). */
    start: () => open().then(() => announce()),
    /**
     * Follow the call's participants on the SFU (`callParticipants(...)` entries with `sfu`):
     * a new one gets a handle (`connected`) and its tracks are pulled; one that left is dropped.
     */
    follow(participants) {
      const present = new Set();
      for (const info of participants) {
        if (!info.sfu || info.peerId === selfKey) continue;
        present.add(info.peerId);
        const handle = handleFor(info.peerId), remote = remotes.get(info.peerId);
        const fresh = remote.session === null;
        remote.session = info.sfu.session;
        if (fresh) for (const listener of peerListeners) { try { listener({ type: 'connected', peer: handle }); } catch { /* A listener's */ } }
        void pull(info.peerId, info.sfu).catch(() => {});
      }
      for (const [peerId, remote] of remotes) {
        if (present.has(peerId) || remote.session === null) continue;
        remotes.delete(peerId);
        for (const mid of remote.pulled.values()) byMid.delete(mid);
        for (const listener of peerListeners) { try { listener({ type: 'disconnected', peer: remote.handle }); } catch { /* A listener's */ } }
      }
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      clearInterval(usageTimer);
      await reportUsage();
      if (sessionId) await api('close', { method: 'PUT', body: { sessionId, endSession: true, tracks: [] } }).catch(() => {});
      try { pc?.close(); } catch { /* Closed */ }
      for (const remote of remotes.values()) for (const listener of peerListeners) { try { listener({ type: 'disconnected', peer: remote.handle }); } catch { /* A listener's */ } }
      remotes.clear(); published.clear(); senders.clear(); peerListeners.clear();
      sessionId = null; pc = null;
    },
  });
}
