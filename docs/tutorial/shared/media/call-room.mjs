// Transport-agnostic WebRTC video/audio + custom binary data streaming + on-device
// per-person transcription controller for Tendriller browser pages.
import { callSignalTopics, mergeUtterances } from '../helpers/call-domain.mjs';
import { anonymousLabel, memberLabel } from '../helpers/member-names.mjs';
import { PRESENCE_EVERY_MS, PRESENCE_TTL_MS, createPresenceRoster } from './call-presence.mjs';

/**
 * Default MediaTransport: binds directly to Chronolog's tab-owned direct RTCPeerConnections
 * (`attachment.rtc`). Swap this for an SFU transport (e.g. Cloudflare Realtime / LiveKit)
 * on a premium tier without changing room, UI, or agent code.
 */
export function createChronologDirectTransport(attachment) {
  if (!attachment?.rtc) throw Error('DIRECT_MEDIA_TRANSPORT_REQUIRES_ATTACHMENT_RTC');
  return Object.freeze({
    kind: 'chronolog-direct',
    peers: () => attachment.rtc.peers(),
    getPeer: peerId => attachment.rtc.getPeer(peerId),
    onPeer: listener => attachment.rtc.onPeer(listener),
    // Ask the session to retry its relayed peers over direct WebRTC (`reconsiderConnections`).
    reconsider: typeof attachment.wake === 'function' ? () => attachment.wake() : undefined,
  });
}

// Promotion from relay to direct is only reconsidered when this asks for it (and on network
// changes, focus and resume); the session itself waits 30 s between attempts per peer.
const RELAY_UPGRADE_EVERY_MS = 30_000;
// A peer the session gave up dialing (its directory hint went stale) is dialed again only when
// the session re-reads the directory: while joined, ask for that once a minute.
const REDISCOVER_EVERY_MS = 60_000;
// A participant who is not (yet) among the page's members re-reads the members at most this often.
const MEMBERS_REFRESH_EVERY_MS = 5_000;
// A received track that has not started this long after it arrived is stuck: after a
// renegotiation glare rollback, Chromium can leave a receiver muted while RTP keeps arriving.
// The receiver then asks the sender (`call/media.resend`) to send its tracks again on fresh
// transceivers. At most once per peer in RESEND_EVERY_MS, on either side.
const RESEND_AFTER_MS = 6_000;
const RESEND_EVERY_MS = 20_000;
// A renegotiation that made no progress for Chronolog's RENEGOTIATION_STALL_MS (10 s) is rolled
// back by Chronolog and reported (`media.onNegotiationFailed`); the browser then renegotiates the
// pending tracks. From this many stalls on one link, this side also sends its tracks again on
// fresh transceivers (as `call/media.resend` does, at most once per RESEND_EVERY_MS).
const RESEND_AFTER_STALLS = 2;

/** Whether this browser can open direct WebRTC connections at all (strict networks may not). */
function probeDirect() {
  try { new globalThis.RTCPeerConnection().close(); return true; } catch { return false; }
}

function adaptiveVideoConstraints(peerCount) {
  if (peerCount <= 2) return { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
  if (peerCount <= 4) return { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24 } };
  return { width: { ideal: 480 }, height: { ideal: 360 }, frameRate: { ideal: 15 } };
}

export function createMediaRoom({
  runtime = globalThis.window?.tendril,
  session,
  attachment,
  callId = 'main',
  transport = attachment?.rtc ? createChronologDirectTransport(attachment) : null,
  transcription = 'model', // 'model' | 'off' | custom transcribe fn
  language,
  persistTranscript = false,
  agentAudio = 'ask', // 'ask' | 'allow' | 'deny'
  allowSyntheticGesture = false,
  resendAfterMs = RESEND_AFTER_MS,
  // Above ~9 online devices each links only its overlay neighbours, so a call asks the session to
  // also link the other joined members directly (full-mesh media); `[]` clears it on Leave.
  preferPeers = ids => session?.extensions?.call?.('participation.preferPeers', [ids]),
  loadVoice = () => (typeof runtime?.loadVoice === 'function' ? runtime.loadVoice() : import(runtime.assetUrl('voice.mjs'))),
  onChange,
  onUtterance,
  onAgentAudioRequest,
} = {}) {
  if (!session) throw Error('createMediaRoom requires a Chronolog session');
  const stop = new AbortController();
  const lifetime = AbortSignal.any([stop.signal, session.signal].filter(Boolean));
  const myKey = session.identity?.publicKey ?? '';

  let joined = false;
  let audioEnabled = false;
  let videoEnabled = false;
  let screenSharing = false;
  let savingTranscript = Boolean(persistTranscript);
  let speakingLevel = 0;
  let seq = 0;

  let localStream = null;
  let screenStream = null;
  let transcriber = null;
  let micSensorHandle = null;
  let camSensorHandle = null;
  let screenSensorHandle = null;
  let wakeLockLease = null;

  // Per peer, the direct link (tab peer handle) the state belongs to. A peer can reconnect
  // over a new link before the old one reports `disconnected`: state of another link is never
  // reused for, or deleted by, the current one.
  const peerSenders = new Map(); // peerId -> { peer, audio?: sender, video?: sender, screen?: sender }
  const remoteMedia = new Map(); // peerId -> { peer, stream: MediaStream, tracks: Map<track, streamId> }
  const roster = createPresenceRoster({ selfKey: myKey, callId });
  let directCapable;
  const canOpenDirect = () => (directCapable ??= probeDirect());
  // The participants the last snapshot showed (see `tick`).
  let shownMembership = '';
  const approvedAudioAgents = new Set();
  const deniedAudioAgents = new Set();
  const liveUtterances = [];
  let durableUtterances = [];
  const listeners = new Set();
  const dataStreamSpecs = new Map(); // label -> { options, listeners, channels: Map<peerId, PeerDataStream> }
  let presenceTimer = null;

  // Speakers are named by the page's members (`session.members()[].displayName`, the name each
  // person chose), never by what a presence signal claims: members without a name show as
  // "Anonymous · <alias>", agents without one by their handle.
  let membersByKey = new Map(); // lowercase key -> member
  let namesKey = '';
  let membersReadAt = 0;
  let membersReading = null;
  const labelFor = (key, { handle } = {}) => {
    const member = membersByKey.get(String(key ?? '').toLowerCase());
    const at = handle ? `@${handle}` : null;
    return member ? memberLabel(member, { handle: at }) : at ?? anonymousLabel(key);
  };
  const refreshMembers = () => {
    if (lifetime.aborted || typeof session.members !== 'function') return Promise.resolve();
    membersReadAt = Date.now();
    return membersReading ??= (async () => {
      try {
        // In-process sessions return the list; attached owners forward a promise.
        const members = await session.members();
        if (!Array.isArray(members) || lifetime.aborted) return;
        const next = new Map();
        for (const member of members) {
          const key = String(member?.principalHex ?? '').toLowerCase();
          if (key) next.set(key, member);
        }
        const nextKey = [...next].map(([key, m]) => `${key}=${typeof m.displayName === 'string' ? m.displayName : ''}`).sort().join('\n');
        membersByKey = next;
        if (nextKey !== namesKey) { namesKey = nextKey; emitChange(); }
      } catch { /* Names stay as they were; labels fall back to anonymous aliases. */ } finally { membersReading = null; }
    })();
  };
  const refreshMembersFor = key => {
    if (!membersByKey.has(String(key ?? '').toLowerCase()) && Date.now() - membersReadAt >= MEMBERS_REFRESH_EVERY_MS) void refreshMembers();
  };
  const offMembers = typeof session.onChange === 'function' ? session.onChange(() => { void refreshMembers(); }) : null;

  const emitChange = () => {
    const snap = snapshot();
    try { onChange?.(snap); } catch {}
    for (const fn of listeners) { try { fn(snap); } catch {} }
  };

  const directPeerIds = () => new Set((transport?.peers() ?? []).map(p => p.peerId));

  // Media goes only to participants in the call: a peer whose presence has not arrived yet (it
  // may be an agent that has not asked for audio), or who left, gets none until it is joined.
  const inCall = info => Boolean(info) && info.joined !== false && info.mode !== 'left' && info.mode !== 'lobby';
  const agentApproved = peerId => agentAudio === 'allow' || approvedAudioAgents.has(peerId);

  const shouldSendAudioTo = peerId => {
    const info = roster.get(peerId);
    if (!inCall(info)) return false;
    if (info.kind !== 'agent') return true;
    if (info.mode === 'transcript') return false;
    if (info.mode === 'audio' || info.mode === 'av') {
      if (agentAudio === 'allow' || approvedAudioAgents.has(peerId)) return true;
      if (agentAudio === 'deny' || deniedAudioAgents.has(peerId)) return false;
      return false;
    }
    return false;
  };

  const shouldSendVideoTo = peerId => {
    const info = roster.get(peerId);
    if (!inCall(info)) return false;
    // An agent sees video only in 'av' mode, with the same explicit approval as audio.
    if (info.kind === 'agent') return info.mode === 'av' && agentApproved(peerId) && !deniedAudioAgents.has(peerId);
    return true;
  };

  const syncTracksToPeer = peer => {
    if (!joined || !peer?.media?.available) return;
    let entry = peerSenders.get(peer.peerId);
    if (!entry || entry.peer !== peer) peerSenders.set(peer.peerId, entry = { peer });

    const audioTrack = localStream?.getAudioTracks()[0] ?? null;
    const videoTrack = localStream?.getVideoTracks()[0] ?? null;
    const screenTrack = screenStream?.getVideoTracks()[0] ?? null;

    if (audioTrack && shouldSendAudioTo(peer.peerId)) {
      if (!entry.audio) {
        try { entry.audio = peer.media.addTrack(audioTrack, localStream); } catch {}
      }
    } else if (entry.audio) {
      try { peer.media.removeTrack(entry.audio); } catch {}
      entry.audio = undefined;
    }

    if (videoTrack && shouldSendVideoTo(peer.peerId)) {
      if (!entry.video) {
        try { entry.video = peer.media.addTrack(videoTrack, localStream); } catch {}
      }
    } else if (entry.video) {
      try { peer.media.removeTrack(entry.video); } catch {}
      entry.video = undefined;
    }

    if (screenTrack && shouldSendVideoTo(peer.peerId)) {
      if (!entry.screen) {
        try { entry.screen = peer.media.addTrack(screenTrack, screenStream); } catch {}
      }
    } else if (entry.screen) {
      try { peer.media.removeTrack(entry.screen); } catch {}
      entry.screen = undefined;
    }
  };

  const syncAllPeers = () => {
    const peers = transport?.peers() ?? [];
    // Adapt outbound camera quality to peer count.
    const camTrack = localStream?.getVideoTracks()[0];
    if (camTrack && typeof camTrack.applyConstraints === 'function') {
      void camTrack.applyConstraints(adaptiveVideoConstraints(peers.length + 1)).catch(() => {});
    }
    for (const peer of peers) syncTracksToPeer(peer);
  };

  // The tile shows one MediaStream per peer holding the tracks that are live right now: a
  // track whose sender stopped (screen share ended, a link replaced) is muted and leaves the
  // stream, so the tile's video element never selects a dead track. Camera video comes before
  // the screen share (the sender names its screen stream in its presence).
  const rebuildRemoteStream = peerId => {
    const media = remoteMedia.get(peerId);
    if (!media) return;
    const screenStreamId = roster.get(peerId)?.screenStreamId ?? null;
    const wanted = [...media.tracks.entries()]
      .filter(([track]) => track.readyState !== 'ended' && !track.muted)
      .sort(([a, aStream], [b, bStream]) => (a.kind === b.kind ? Number(aStream === screenStreamId) - Number(bStream === screenStreamId) : 0))
      .map(([track]) => track);
    const current = media.stream.getTracks();
    if (current.length === wanted.length && current.every((track, i) => track === wanted[i])) return;
    // One MediaStream per link, changed in place (the tile's video element keeps playing it).
    // Order matters to the video element (it plays the first video track): when the order is
    // wrong, take the tracks out and put them back in order.
    const kept = current.filter(track => wanted.includes(track));
    const appended = [...kept, ...wanted.filter(track => !kept.includes(track))];
    const ordered = appended.every((track, i) => track === wanted[i]);
    for (const track of current) if (!ordered || !wanted.includes(track)) media.stream.removeTrack(track);
    const present = media.stream.getTracks();
    for (const track of wanted) if (!present.includes(track)) media.stream.addTrack(track);
  };

  const lastResendRequest = new Map(); // peerId -> ms
  const lastResend = new Map(); // peerId -> ms
  /** Ask `peer` to send its tracks again on fresh transceivers (at most once per RESEND_EVERY_MS). */
  const requestResend = peer => {
    if (lifetime.aborted || !joined) return;
    if (transport?.getPeer(peer.peerId) !== peer || !inCall(roster.get(peer.peerId))) return;
    const now = Date.now();
    if (now - (lastResendRequest.get(peer.peerId) ?? -Infinity) < RESEND_EVERY_MS) return;
    lastResendRequest.set(peer.peerId, now);
    void session.signals?.send(callSignalTopics.mediaResend, { callId, to: peer.peerId, atMs: now }, { ttlMs: 10_000, signal: lifetime }).catch(() => {});
  };
  const watchTrackStart = (peer, track) => {
    const timer = setTimeout(() => {
      track.removeEventListener?.('unmute', started);
      if (!track.muted || track.readyState === 'ended') return;
      requestResend(peer);
    }, resendAfterMs);
    const started = () => clearTimeout(timer);
    track.addEventListener?.('unmute', started, { once: true });
    timer.unref?.();
  };
  /** Send our tracks to `peerId` again on fresh transceivers (its receivers never started). */
  const resendTo = peerId => {
    const peer = transport?.getPeer(peerId);
    const entry = peerSenders.get(peerId);
    if (!peer || !entry || entry.peer !== peer) return;
    const now = Date.now();
    if (now - (lastResend.get(peerId) ?? -Infinity) < RESEND_EVERY_MS) return;
    lastResend.set(peerId, now);
    for (const kind of ['audio', 'video', 'screen']) {
      if (entry[kind]) { try { peer.media.removeTrack(entry[kind]); } catch {} }
    }
    peerSenders.set(peerId, { peer });
    syncTracksToPeer(peer);
  };

  const negotiationFailures = new Map(); // peerId -> { peer, failures }
  const attachedPeers = new WeakSet();
  const attachIncomingPeer = peer => {
    if (!peer || attachedPeers.has(peer)) return;
    attachedPeers.add(peer);
    if (peer.media?.available && typeof peer.media.onNegotiationFailed === 'function') {
      peer.media.onNegotiationFailed(({ failures }) => {
        if (lifetime.aborted || transport?.getPeer(peer.peerId) !== peer) return;
        negotiationFailures.set(peer.peerId, { peer, failures });
        if (joined && failures >= RESEND_AFTER_STALLS) resendTo(peer.peerId);
        emitChange();
      });
    }
    if (peer.media?.available) {
      peer.media.onTrack(({ track, streams }) => {
        if (!track) return;
        let media = remoteMedia.get(peer.peerId);
        if (!media || media.peer !== peer) remoteMedia.set(peer.peerId, media = { peer, stream: new MediaStream(), tracks: new Map() });
        if (!media.tracks.has(track)) {
          media.tracks.set(track, streams?.[0]?.id ?? null);
          if (track.muted) watchTrackStart(peer, track);
          const refresh = () => {
            if (remoteMedia.get(peer.peerId) !== media) return;
            if (track.readyState === 'ended') media.tracks.delete(track);
            rebuildRemoteStream(peer.peerId);
            emitChange();
          };
          track.addEventListener?.('ended', refresh, { once: true });
          track.addEventListener?.('mute', refresh);
          track.addEventListener?.('unmute', refresh);
        } else if (track.muted) watchTrackStart(peer, track);
        rebuildRemoteStream(peer.peerId);
        emitChange();
      });
    }
    if (peer.streams?.available) {
      peer.streams.onStream(stream => {
        const spec = dataStreamSpecs.get(stream.label);
        if (!spec) return;
        spec.channels.set(peer.peerId, stream);
        void (async () => {
          try {
            for await (const data of stream.messages(lifetime)) {
              for (const fn of spec.listeners) {
                try { fn({ peerId: peer.peerId, data }); } catch {}
              }
            }
          } finally {
            if (spec.channels.get(peer.peerId) === stream) spec.channels.delete(peer.peerId);
          }
        })();
      });
      // Open any already-registered room data streams to this peer.
      for (const [label, spec] of dataStreamSpecs) {
        if (!spec.channels.has(peer.peerId) && myKey < peer.peerId) {
          try {
            const ch = peer.streams.open(label, spec.options);
            spec.channels.set(peer.peerId, ch);
            void (async () => {
              try {
                for await (const data of ch.messages(lifetime)) {
                  for (const fn of spec.listeners) { try { fn({ peerId: peer.peerId, data }); } catch {} }
                }
              } finally {
                if (spec.channels.get(peer.peerId) === ch) spec.channels.delete(peer.peerId);
              }
            })();
          } catch {}
        }
      }
    }
    syncTracksToPeer(peer);
    emitChange();
  };

  const offTransport = transport?.onPeer(({ type, peer }) => {
    if (type === 'connected') attachIncomingPeer(peer);
    else {
      // Only the link this state belongs to may retire it (a replacement may already be up).
      if (peerSenders.get(peer.peerId)?.peer === peer) peerSenders.delete(peer.peerId);
      if (remoteMedia.get(peer.peerId)?.peer === peer) remoteMedia.delete(peer.peerId);
      for (const spec of dataStreamSpecs.values()) spec.channels.delete(peer.peerId);
      // A closed tab takes its links with it: lapse its presence within seconds unless it
      // heartbeats again over another link.
      if (!transport.getPeer(peer.peerId)) roster.linkLost(peer.peerId);
      emitChange();
    }
  });

  const publishPresence = async (override = {}) => {
    if (lifetime.aborted || !session.signals) return;
    try {
      await session.signals.send(callSignalTopics.presence, {
        callId,
        kind: 'human',
        mode: joined ? 'av' : 'lobby',
        joined,
        muted: !audioEnabled,
        cameraOn: videoEnabled,
        screenSharing,
        speaking: speakingLevel > 0.08,
        savingTranscript,
        direct: canOpenDirect(),
        ...(screenStream ? { screenStreamId: screenStream.id } : {}),
        atMs: Date.now(),
        everyMs: PRESENCE_EVERY_MS,
        ...override,
      }, { ttlMs: PRESENCE_TTL_MS, signal: lifetime });
    } catch { /* Ephemeral presence drops cleanly when offline. */ }
  };

  // Participants leave the grid on their own clock (missed heartbeats, a closed link), not
  // only when a signal arrives: re-render whenever the set of current participants changes.
  // While joined, ask the session to reconsider its connections (`transport.reconsider`): for a
  // relayed participant that could use direct WebRTC (both browsers can open direct
  // connections; asked from the lower-keyed side only) every 30 s, and once a minute anyway so
  // peers it stopped dialing are found again.
  let lastUpgradeAt = 0, lastRediscoverAt = 0;
  // The call members this device asked the session to link directly (`preferPeers`), as a key.
  let preferredKey = '';
  const syncPreferredPeers = () => {
    if (transport?.kind === 'cloudflare-sfu') return;
    const ids = joined && !lifetime.aborted ? roster.current().filter(inCall).map(info => info.authorId).filter(id => id !== myKey).sort() : [];
    const key = ids.join(',');
    if (key === preferredKey) return;
    preferredKey = key;
    try { void Promise.resolve(preferPeers?.(ids)).catch(() => {}); } catch {}
  };
  // A participant whose presence says its camera is on but whose video has not played here for
  // resendAfterMs (a renegotiated or re-added transceiver whose receiver stays muted, which fires
  // no new track event) is asked to send again, like a track that never started.
  const videoMissingSince = new Map(); // peerId -> ms
  const checkMissingVideo = () => {
    const now = Date.now();
    for (const info of joined ? roster.current() : []) {
      const peer = transport?.getPeer?.(info.authorId);
      const live = [...(remoteMedia.get(info.authorId)?.tracks.keys() ?? [])].some(track => track.kind === 'video' && !track.muted && track.readyState !== 'ended');
      if (!inCall(info) || !info.cameraOn || info.mode === 'audio' || !peer?.media?.available || live) { videoMissingSince.delete(info.authorId); continue; }
      const since = videoMissingSince.get(info.authorId);
      if (since === undefined) { videoMissingSince.set(info.authorId, now); continue; }
      if (now - since >= resendAfterMs) { videoMissingSince.set(info.authorId, now); requestResend(peer); }
    }
    if (!joined) videoMissingSince.clear();
  };
  const tick = () => {
    if (lifetime.aborted) return;
    if (roster.membershipKey() !== shownMembership) emitChange();
    syncPreferredPeers();
    checkMissingVideo();
    if (!joined || typeof transport?.reconsider !== 'function') return;
    const now = Date.now();
    const direct = directPeerIds();
    const relayed = canOpenDirect() && now - lastUpgradeAt >= RELAY_UPGRADE_EVERY_MS && roster.current().some(info => info.kind !== 'agent'
      && info.direct === true && info.mode === 'av' && !direct.has(info.authorId) && myKey < info.authorId);
    if (!relayed && now - lastRediscoverAt < REDISCOVER_EVERY_MS) return;
    if (relayed) lastUpgradeAt = now;
    lastRediscoverAt = now;
    try { transport.reconsider(); } catch {}
  };
  const rosterTimer = setInterval(tick, 1_000);
  rosterTimer.unref?.();

  // Subscribe to call presence and live transcripts over session.signals.
  const signalLoop = (async () => {
    if (!session.signals) return;
    try {
      for await (const frame of session.signals.subscribe({
        topics: [callSignalTopics.presence, callSignalTopics.final, callSignalTopics.mediaResend],
        mode: 'all',
        signal: lifetime,
      })) {
        const payload = frame.payload;
        if (!payload || typeof payload !== 'object') continue;
        if (frame.topic === callSignalTopics.presence) {
          const { accepted, previous: prev } = roster.apply(frame);
          if (!accepted) continue;
          refreshMembersFor(frame.authorId);
          if (payload.screenStreamId !== prev?.screenStreamId) rebuildRemoteStream(frame.authorId);
          if (payload.kind === 'agent' && (payload.mode === 'audio' || payload.mode === 'av')) {
            if (agentAudio === 'ask' && !approvedAudioAgents.has(frame.authorId) && !deniedAudioAgents.has(frame.authorId) && prev?.mode !== payload.mode) {
              try { onAgentAudioRequest?.({ agentKey: frame.authorId, handle: payload.handle, bio: payload.bio, mode: payload.mode }); } catch {}
            }
          }
          // Joining, leaving or changing mode decides what this peer is sent.
          const peer = transport?.getPeer(frame.authorId);
          if (peer) syncTracksToPeer(peer);
          emitChange();
        } else if (frame.topic === callSignalTopics.mediaResend) {
          if (payload.callId === callId && payload.to === myKey && frame.authorId !== myKey && joined) resendTo(frame.authorId);
        } else if (frame.topic === callSignalTopics.final) {
          if (payload.callId !== callId || !payload.text) continue;
          const utterance = {
            utteranceId: String(payload.utteranceId ?? crypto.randomUUID()),
            callId,
            author: frame.authorId,
            displayName: labelFor(frame.authorId, { handle: roster.get(frame.authorId)?.handle }),
            seq: typeof payload.seq === 'number' ? payload.seq : 0,
            text: String(payload.text),
            startedAtMs: Number(payload.startedAtMs) || Date.now(),
            endedAtMs: Number(payload.endedAtMs) || Date.now(),
            language: payload.language,
            persisted: false,
          };
          liveUtterances.push(utterance);
          if (liveUtterances.length > 500) liveUtterances.shift();
          try { onUtterance?.(utterance); } catch {}
          emitChange();
        }
      }
    } catch { /* Closed. */ }
  })();

  const handleLocalSegment = async segment => {
    const utterance = {
      utteranceId: segment.utteranceId,
      callId,
      author: myKey,
      displayName: labelFor(myKey),
      seq: ++seq,
      text: segment.text,
      startedAtMs: segment.startedAtMs,
      endedAtMs: segment.endedAtMs,
      language: segment.language,
      persisted: savingTranscript,
    };
    liveUtterances.push(utterance);
    if (liveUtterances.length > 500) liveUtterances.shift();
    try { onUtterance?.(utterance); } catch {}
    emitChange();

    // Always broadcast low-latency live caption signal.
    if (session.signals) {
      void session.signals.send(callSignalTopics.final, {
        callId,
        utteranceId: utterance.utteranceId,
        seq: utterance.seq,
        text: utterance.text,
        startedAtMs: utterance.startedAtMs,
        endedAtMs: utterance.endedAtMs,
        language: utterance.language,
      }, { ttlMs: 30_000, signal: lifetime }).catch(() => {});
    }

    // Persist to durable Chronolog history only when opt-in transcript saving is enabled.
    if (savingTranscript && typeof session.command === 'function') {
      void session.command('callTranscriptAppend', {
        callId,
        utteranceId: utterance.utteranceId,
        seq: utterance.seq,
        text: utterance.text,
        startedAtMs: utterance.startedAtMs,
        endedAtMs: utterance.endedAtMs,
        ...(utterance.language ? { language: utterance.language } : {}),
      }, { operationId: `utterance:${utterance.utteranceId}` }).catch(() => {});
    }
  };

  const stopHardware = async () => {
    try { transcriber?.dispose(); } catch {}
    transcriber = null;
    for (const entry of peerSenders.values()) {
      const peer = entry.peer;
      if (peer?.media?.available) {
        if (entry.audio) try { peer.media.removeTrack(entry.audio); } catch {}
        if (entry.video) try { peer.media.removeTrack(entry.video); } catch {}
        if (entry.screen) try { peer.media.removeTrack(entry.screen); } catch {}
      }
    }
    peerSenders.clear();
    for (const track of localStream?.getTracks() ?? []) { try { track.stop(); } catch {} }
    for (const track of screenStream?.getTracks() ?? []) { try { track.stop(); } catch {} }
    localStream = null;
    screenStream = null;
    audioEnabled = false;
    videoEnabled = false;
    screenSharing = false;
    speakingLevel = 0;
    try { micSensorHandle?.unregister(); } catch {}
    try { camSensorHandle?.unregister(); } catch {}
    try { screenSensorHandle?.unregister(); } catch {}
    micSensorHandle = camSensorHandle = screenSensorHandle = null;
    if (wakeLockLease) { try { await wakeLockLease.release(); } catch {} wakeLockLease = null; }
  };

  const leave = async () => {
    if (!joined) return;
    joined = false;
    syncPreferredPeers();
    if (presenceTimer) { clearInterval(presenceTimer); presenceTimer = null; }
    await stopHardware();
    await publishPresence({ joined: false, mode: 'left', muted: true, cameraOn: false, screenSharing: false });
    emitChange();
  };

  const offSensors = runtime?.on?.('sensors_stopped', () => { void leave(); });
  const onPageHide = () => { void leave(); };
  globalThis.window?.addEventListener?.('pagehide', onPageHide);

  const join = async (event, { audio = true, video = true, deviceIds } = {}) => {
    if (!allowSyntheticGesture && event && event.isTrusted !== true) {
      throw Error('Joining a call with camera/microphone requires a trusted user gesture.');
    }
    if (joined) return snapshot();
    void refreshMembers();

    // Register sensors BEFORE calling getUserMedia so Stop sensors cancels pending prompts.
    if (audio && runtime?.sensors?.register) {
      micSensorHandle = runtime.sensors.register({ kind: 'microphone', label: 'Call microphone', state: 'pending', stop: () => leave() });
    }
    if (video && runtime?.sensors?.register) {
      camSensorHandle = runtime.sensors.register({ kind: 'camera', label: 'Call camera', state: 'pending', stop: () => leave() });
    }

    try {
      if (audio || video) {
        const constraints = {
          audio: audio ? {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
            ...(deviceIds?.audio ? { deviceId: { exact: deviceIds.audio } } : {}),
          } : false,
          video: video ? {
            ...adaptiveVideoConstraints((transport?.peers().length ?? 0) + 1),
            ...(deviceIds?.video ? { deviceId: { exact: deviceIds.video } } : {}),
          } : false,
        };
        localStream = await navigator.mediaDevices.getUserMedia(constraints);
        if (micSensorHandle?.signal?.aborted || camSensorHandle?.signal?.aborted) {
          await stopHardware();
          throw Error('Call media cancelled');
        }
        audioEnabled = localStream.getAudioTracks().length > 0;
        videoEnabled = localStream.getVideoTracks().length > 0;
        if (audioEnabled) micSensorHandle?.setState('active'); else micSensorHandle?.unregister();
        if (videoEnabled) camSensorHandle?.setState('active'); else camSensorHandle?.unregister();
      }
      if (runtime?.sensors?.wakeLock) {
        wakeLockLease = await runtime.sensors.wakeLock({ label: 'Active video call', autoReacquire: true }).catch(() => null);
      }

      joined = true;
      lastRediscoverAt = Date.now();
      syncAllPeers();
      syncPreferredPeers();
      await publishPresence();
      presenceTimer = setInterval(() => { void publishPresence(); }, PRESENCE_EVERY_MS);

      // Start continuous on-device per-person transcription on the local AEC mic track.
      if (audioEnabled && transcription !== 'off' && localStream) {
        try {
          const voiceMod = await loadVoice();
          if (typeof voiceMod?.createStreamTranscriber === 'function' && joined) {
            transcriber = voiceMod.createStreamTranscriber(runtime, {
              stream: localStream,
              language,
              ...(typeof transcription === 'function' ? { transcribe: transcription } : {}),
              onSegment: segment => { void handleLocalSegment(segment); },
              onLevel: level => {
                const wasSpeaking = speakingLevel > 0.08;
                speakingLevel = level;
                if ((level > 0.08) !== wasSpeaking) emitChange();
              },
            });
            void transcriber.start().catch(() => {});
          }
        } catch { /* Transcription stays optional; call audio/video keeps working. */ }
      }

      emitChange();
      return snapshot();
    } catch (error) {
      await stopHardware();
      emitChange();
      throw error;
    }
  };

  const setAudioEnabled = enabled => {
    audioEnabled = Boolean(enabled);
    for (const track of localStream?.getAudioTracks() ?? []) track.enabled = audioEnabled;
    if (audioEnabled) transcriber?.resume(); else transcriber?.pause();
    void publishPresence();
    emitChange();
  };

  const setVideoEnabled = enabled => {
    videoEnabled = Boolean(enabled);
    for (const track of localStream?.getVideoTracks() ?? []) track.enabled = videoEnabled;
    void publishPresence();
    emitChange();
  };

  const startScreenShare = async event => {
    if (!allowSyntheticGesture && event && event.isTrusted !== true) {
      throw Error('Screen sharing requires a trusted user gesture.');
    }
    if (!joined || screenSharing) return;
    if (runtime?.sensors?.register) {
      screenSensorHandle = runtime.sensors.register({ kind: 'screen', label: 'Screen share', state: 'pending', stop: () => stopScreenShare() });
    }
    try {
      screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      if (screenSensorHandle?.signal?.aborted) { stopScreenShare(); return; }
      screenSharing = true;
      screenSensorHandle?.setState('active');
      screenStream.getVideoTracks()[0]?.addEventListener('ended', () => { stopScreenShare(); }, { once: true });
      syncAllPeers();
      void publishPresence();
      emitChange();
    } catch (error) {
      screenSensorHandle?.unregister(); screenSensorHandle = null;
      throw error;
    }
  };

  const stopScreenShare = () => {
    if (!screenStream) return;
    for (const track of screenStream.getTracks()) { try { track.stop(); } catch {} }
    screenStream = null;
    screenSharing = false;
    try { screenSensorHandle?.unregister(); } catch {}
    screenSensorHandle = null;
    syncAllPeers();
    void publishPresence();
    emitChange();
  };

  const approveAgentAudio = (agentKey, allow) => {
    if (allow) { approvedAudioAgents.add(agentKey); deniedAudioAgents.delete(agentKey); }
    else { deniedAudioAgents.add(agentKey); approvedAudioAgents.delete(agentKey); }
    const peer = transport?.getPeer(agentKey);
    if (peer) syncTracksToPeer(peer);
    emitChange();
  };

  const setPersistTranscript = enabled => {
    savingTranscript = Boolean(enabled);
    void publishPresence();
    emitChange();
  };

  const sendOnChannel = (ch, data) => {
    if (ch.readyState === 'open') {
      try { ch.send(data); } catch {}
      return;
    }
    if (ch.readyState !== 'connecting') return;
    // Newly created DCEP DataChannels spend a few ms in 'connecting' before SCTP opens them.
    let pending = ch._pendingOutgoing;
    if (!pending) {
      pending = ch._pendingOutgoing = [];
      const flush = () => {
        if (ch.readyState === 'open') {
          for (const item of pending.splice(0)) { try { ch.send(item); } catch {} }
          return;
        }
        if (ch.readyState === 'connecting' && !lifetime.aborted) setTimeout(flush, 10);
      };
      setTimeout(flush, 10);
    }
    if (pending.length < 32) pending.push(data);
  };

  const dataStream = (label, options = {}) => {
    let spec = dataStreamSpecs.get(label);
    if (!spec) {
      spec = { options, listeners: new Set(), channels: new Map() };
      dataStreamSpecs.set(label, spec);
      for (const peer of transport?.peers() ?? []) {
        if (!peer.streams?.available) continue;
        try {
          const ch = peer.streams.open(label, options);
          spec.channels.set(peer.peerId, ch);
          void (async () => {
            try {
              for await (const data of ch.messages(lifetime)) {
                for (const fn of spec.listeners) { try { fn({ peerId: peer.peerId, data }); } catch {} }
              }
            } finally {
              if (spec.channels.get(peer.peerId) === ch) spec.channels.delete(peer.peerId);
            }
          })();
        } catch {}
      }
    }
    return Object.freeze({
      label,
      directPeers: () => [...spec.channels.keys()],
      send(data, targetPeerId = null) {
        if (targetPeerId) {
          const target = spec.channels.get(targetPeerId);
          if (target) sendOnChannel(target, data);
          return;
        }
        for (const ch of spec.channels.values()) sendOnChannel(ch, data);
      },
      onMessage(listener) {
        spec.listeners.add(listener);
        return () => { spec.listeners.delete(listener); };
      },
      close() {
        for (const ch of spec.channels.values()) { try { ch.close(); } catch {} }
        spec.channels.clear();
        spec.listeners.clear();
        dataStreamSpecs.delete(label);
      },
    });
  };

  function snapshot() {
    const direct = directPeerIds();
    const isSfu = transport?.kind === 'cloudflare-sfu';
    const transportState = typeof transport?.state === 'function' ? transport.state() : null;
    const participants = [];
    // Joined participants whose heartbeat is current; never this device itself.
    for (const info of roster.current()) {
      const peerId = info.authorId;
      const hasMedia = direct.has(peerId);
      participants.push({
        peerId,
        displayName: labelFor(peerId, { handle: info.handle }),
        kind: info.kind || 'human',
        handle: info.handle,
        mode: info.mode,
        joined: true,
        direct: info.direct !== false,
        muted: Boolean(info.muted),
        cameraOn: Boolean(info.cameraOn),
        screenSharing: Boolean(info.screenSharing),
        speaking: Boolean(info.speaking),
        transportKind: hasMedia ? (isSfu ? 'sfu' : 'direct') : 'relay',
        mediaAvailable: hasMedia,
        // Renegotiations of the current link Chronolog gave up on (rolled back and retried).
        negotiationFailures: (() => { const f = negotiationFailures.get(peerId); return f && f.peer === transport?.getPeer(peerId) ? f.failures : 0; })(),
        stream: remoteMedia.get(peerId)?.stream ?? null,
        audioApproved: info.kind === 'agent' ? (agentAudio === 'allow' || approvedAudioAgents.has(peerId)) : true,
      });
    }
    const humans = participants.filter(p => p.kind !== 'agent');
    shownMembership = participants.map(p => p.peerId).join(',');
    if (joined && typeof transport?.evaluate === 'function') {
      const hasRelayOnlyPeer = humans.some(p => !p.mediaAvailable);
      void transport.evaluate({ peerCount: humans.length, hasRelayOnlyPeer }).catch(() => {});
    }
    return Object.freeze({
      callId,
      joined,
      selfKey: myKey,
      displayName: labelFor(myKey),
      // Changes whenever a member's name changes (renderers keyed on content repaint on it).
      namesKey,
      audioEnabled,
      videoEnabled,
      screenSharing,
      speakingLevel,
      savingTranscript,
      localStream,
      screenStream,
      transportKind: transport?.kind ?? 'chronolog-direct',
      transportState,
      participants,
      agents: participants.filter(p => p.kind === 'agent'),
      humans,
      // Labelled now, from the current members: durable entries carry only their author's key.
      transcript: mergeUtterances(durableUtterances, liveUtterances).map(u => ({ ...u, displayName: labelFor(u.author, { handle: roster.get(u.author)?.handle }) })),
    });
  }

  const setDurableUtterances = items => {
    durableUtterances = Array.isArray(items) ? items : [];
    emitChange();
  };

  const dispose = async () => {
    await leave();
    stop.abort(new Error('MEDIA_ROOM_DISPOSED'));
    clearInterval(rosterTimer);
    offMembers?.();
    offTransport?.();
    if (typeof transport?.dispose === 'function') await transport.dispose().catch(() => {});
    offSensors?.();
    globalThis.window?.removeEventListener?.('pagehide', onPageHide);
    for (const spec of dataStreamSpecs.values()) {
      for (const ch of spec.channels.values()) { try { ch.close(); } catch {} }
    }
    dataStreamSpecs.clear();
    listeners.clear();
    await signalLoop;
  };

  void refreshMembers();

  return Object.freeze({
    snapshot,
    join,
    leave,
    setAudioEnabled,
    setVideoEnabled,
    startScreenShare,
    stopScreenShare,
    approveAgentAudio,
    setPersistTranscript,
    setDurableUtterances,
    /** The label for a key: its page member name, an agent's `@handle`, else "Anonymous · <alias>". */
    labelFor,
    dataStream,
    subscribe(listener) {
      listeners.add(listener);
      try { listener(snapshot()); } catch {}
      return () => { listeners.delete(listener); };
    },
    dispose,
  });
}
