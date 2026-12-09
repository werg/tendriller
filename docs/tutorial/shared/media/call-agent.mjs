// High-level native agent API for following a Tendriller video/audio call:
// - mode: 'transcript' (default) -> zero RTP tracks, exact per-person speaker attribution,
//   works over direct WebRTC, relay fallback, offline catchup, and multi-agent @handles.
// - mode: 'audio' (opt-in) -> asks for a direct link to each person in the call (the page's
//   direct peers, `owner.rtc` of `openNativePage`: Werift in the agent's own process) and receives
//   their audio once they approve it, exposing per-speaker `.rtp`, `.pcm({ sampleRate })`,
//   `.utterances({ vad })`, plus `publishAudio()` and `openDataStream()`.
import { callSignalTopics, mergeUtterances } from '../helpers/call-domain.mjs';
import { parseAddressing, shouldAgentRespond } from '../helpers/agent-requests.mjs';
import { createRtpAudioPublisher, createRtpAudioReceiver } from './native-audio.mjs';
import { PRESENCE_EVERY_MS, PRESENCE_TTL_MS, presenceExpiresAt } from './call-presence.mjs';
import { anonymousLabel, memberLabel } from '../helpers/member-names.mjs';

// A participant who is not (yet) among the page's members re-reads the members at most this often.
const MEMBERS_REFRESH_EVERY_MS = 5_000;
// An attempt at a direct link that failed (the person has not approved this agent's audio yet, or
// their network refuses direct WebRTC) is tried again after this long, as the call room does.
const DIRECT_RETRY_MS = 15_000;

export function followCall(session, {
  callId = 'main',
  handle = '',
  bio = '',
  mode = 'transcript', // 'transcript' | 'audio'
  roster = null,
  rtc = null, // the page's direct peers (`owner.rtc`): needed for mode 'audio'
  decodeOpus,
  defaultSampleRate = 16_000,
  onUtterance,
  onAudioTrack,
  onRosterChange,
  onDataStream,
  signal,
} = {}) {
  if (!session) throw Error('followCall requires an opened Chronolog session');
  if (!['transcript', 'audio'].includes(mode)) throw Error('followCall mode must be "transcript" or "audio"');
  if (mode === 'audio' && typeof rtc?.connect !== 'function') throw Error('followCall mode "audio" needs the page\'s direct peers (rtc: owner.rtc)');

  const stop = new AbortController();
  const lifetime = AbortSignal.any([stop.signal, signal, session.signal].filter(Boolean));
  const myKey = session.identity?.publicKey ?? '';

  const participants = new Map();
  const seenUtterances = new Set();
  const liveUtterances = [];
  const audioReceivers = new Map(); // peerId -> receiver
  const directLinks = new Map();    // peerId -> direct peer handle (`rtc.peers()`)
  const directAttempts = new Map(); // peerId -> { at, pending }
  const publishedTracks = [];       // tracks from publishAudio(), sent on every link
  let durableUtterances = [];
  let presenceTimer = null;
  let offPeers = null;

  // Speakers are named by the page's members (`session.members()[].displayName`, the name each
  // person chose): an agent without one by its `@handle`, anyone else as "Anonymous · <alias>".
  let membersByKey = new Map(); // lowercase key -> member
  let membersReadAt = 0;
  let membersReading = null;
  const refreshMembers = () => {
    if (lifetime.aborted || typeof session.members !== 'function') return Promise.resolve();
    membersReadAt = Date.now();
    return membersReading ??= (async () => {
      try {
        const members = await session.members();
        if (!Array.isArray(members)) return;
        const next = new Map();
        for (const member of members) {
          const key = String(member?.principalHex ?? '').toLowerCase();
          if (key) next.set(key, member);
        }
        membersByKey = next;
      } catch { /* Labels fall back to handles and anonymous aliases. */ } finally { membersReading = null; }
    })();
  };
  const speakerName = authorId => {
    const handle = participants.get(authorId)?.handle;
    const at = handle ? `@${handle}` : null;
    const member = membersByKey.get(String(authorId ?? '').toLowerCase());
    return member ? memberLabel(member, { handle: at }) : at ?? anonymousLabel(authorId);
  };

  const deliverUtterance = (utterance) => {
    if (seenUtterances.has(utterance.utteranceId)) return;
    seenUtterances.add(utterance.utteranceId);
    const addressing = parseAddressing(utterance.text, roster);
    const syntheticMessage = {
      author: utterance.author,
      channel: 'chat',
      to: addressing.to,
      text: utterance.text,
      expectReply: true,
      hopCount: 0,
    };
    const shouldRespond = roster
      ? shouldAgentRespond(syntheticMessage, { selfPublicKey: myKey, selfHandle: handle, roster })
      : addressing.explicit && addressing.handles.some(h => h === '*' || h.toLowerCase() === handle.toLowerCase());
    const enriched = Object.freeze({
      ...utterance,
      speakerId: utterance.author,
      displayName: speakerName(utterance.author),
      addressedTo: addressing.handles,
      shouldRespond,
    });
    liveUtterances.push(enriched);
    if (liveUtterances.length > 500) liveUtterances.shift();
    try { onUtterance?.(enriched); } catch {}
  };

  const publishPresence = async (override = {}) => {
    if (lifetime.aborted || !session.signals) return;
    if ((session.status?.connectedPeers ?? 0) === 0 && !override.force) return;
    try {
      await session.signals.send(callSignalTopics.presence, {
        callId,
        kind: 'agent',
        handle,
        bio,
        mode,
        joined: true,
        muted: true,
        cameraOn: false,
        screenSharing: false,
        // People in the call ask for a direct link to an audio agent once they approve it
        direct: mode === 'audio',
        atMs: Date.now(),
        everyMs: PRESENCE_EVERY_MS,
        ...override,
      }, { ttlMs: PRESENCE_TTL_MS, signal: lifetime });
    } catch {}
  };

  const offStatus = session.onStatus(status => {
    if ((status?.connectedPeers ?? 0) > 0) void publishPresence();
  });
  presenceTimer = setInterval(() => { void publishPresence(); }, PRESENCE_EVERY_MS);
  presenceTimer.unref?.();
  void publishPresence();

  // Observe live signals (presence + live utterances).
  const signalLoop = (async () => {
    if (!session.signals) return;
    try {
      for await (const frame of session.signals.subscribe({
        topics: [callSignalTopics.presence, callSignalTopics.final],
        mode: 'all',
        signal: lifetime,
      })) {
        const payload = frame.payload;
        if (!payload || typeof payload !== 'object' || payload.callId !== callId) continue;
        if (frame.topic === callSignalTopics.presence) {
          // Our own presence comes back over the same subscription: we are not a participant of ourselves.
          if (frame.authorId === myKey) continue;
          if (payload.joined === false) participants.delete(frame.authorId);
          else {
            participants.set(frame.authorId, { ...payload, peerId: frame.authorId, receivedAtMs: Date.now() });
            // A newcomer's name is read before its first utterance is labelled (bounded wait).
            if (!membersByKey.has(frame.authorId.toLowerCase()) && Date.now() - membersReadAt >= MEMBERS_REFRESH_EVERY_MS) {
              await Promise.race([refreshMembers(), new Promise(resolve => setTimeout(resolve, 2_000).unref?.())]);
            }
          }
          try { onRosterChange?.([...participants.values()]); } catch {}
        } else if (frame.topic === callSignalTopics.final && payload.text) {
          deliverUtterance({
            utteranceId: String(payload.utteranceId ?? crypto.randomUUID()),
            callId,
            author: frame.authorId,
            seq: typeof payload.seq === 'number' ? payload.seq : 0,
            text: String(payload.text),
            startedAtMs: Number(payload.startedAtMs) || Date.now(),
            endedAtMs: Number(payload.endedAtMs) || Date.now(),
            language: payload.language,
            isFinal: true,
            persisted: false,
          });
        }
      }
    } catch {}
  })();

  // Observe durable persisted utterances (catches up late joins & offline restarts).
  const refreshDurable = async () => {
    // Members change on the same log (a join, a chosen name): re-read them with the state.
    const reading = refreshMembers();
    if (lifetime.aborted || typeof session.query !== 'function') return;
    try {
      const state = await session.query('callState', { callId });
      await reading;
      if (!state) return;
      durableUtterances = state.utterances ?? [];
      for (const u of durableUtterances) {
        deliverUtterance({ ...u, isFinal: true, persisted: true });
      }
    } catch { /* App may not define callState query if using ephemeral signals only. */ }
  };
  const offChanges = typeof session.onChange === 'function'
    ? session.onChange(() => { void refreshDurable(); })
    : () => {};
  void refreshDurable();

  // Direct links (mode 'audio'): Werift RTP audio tracks of each person who approved this agent,
  // custom data streams, and the tracks of publishAudio().
  const attachLink = peer => {
    directLinks.set(peer.peerId, peer);
    if (peer.streams?.available && onDataStream) {
      peer.streams.onStream(stream => {
        try { onDataStream({ peerId: peer.peerId, displayName: speakerName(peer.peerId), stream }); } catch {}
      });
    }
    if (peer.media?.available) {
      for (const track of publishedTracks) { try { peer.media.addTrack(track); } catch {} }
      peer.media.onTrack(({ track }) => {
        if (track?.kind !== 'audio') return;
        audioReceivers.get(peer.peerId)?.close();
        const receiver = createRtpAudioReceiver(track, { signal: peer.signal, decodeOpus, defaultSampleRate });
        audioReceivers.set(peer.peerId, receiver);
        const speaker = Object.freeze({
          speakerId: peer.peerId,
          displayName: speakerName(peer.peerId),
          peerId: peer.peerId,
        });
        try { onAudioTrack?.(speaker, receiver); } catch {}
      });
    }
  };
  // Ask for a link to each person in the call whose browser can open one; they connect back once
  // they approve this agent's audio.
  const connectDirect = () => {
    if (mode !== 'audio' || lifetime.aborted) return;
    const now = Date.now();
    for (const info of participants.values()) {
      const peerId = info.peerId;
      if (info.kind === 'agent' || info.direct !== true || info.joined === false || info.mode === 'lobby' || info.mode === 'left') continue;
      if (now >= presenceExpiresAt(info) || directLinks.has(peerId)) continue;
      const last = directAttempts.get(peerId);
      if (last && (last.pending || now - last.at < DIRECT_RETRY_MS)) continue;
      const attempt = { at: now, pending: true };
      directAttempts.set(peerId, attempt);
      void Promise.resolve().then(() => rtc.connect(peerId)).catch(() => {})
        .finally(() => { attempt.pending = false; attempt.at = Date.now(); });
    }
  };
  let directTimer = null;
  if (mode === 'audio') {
    offPeers = rtc.onPeer(({ type, peer }) => {
      if (type === 'connected') attachLink(peer);
      // A replaced link's late `disconnected` must not drop its successor.
      else if (directLinks.get(peer.peerId) === peer) {
        directLinks.delete(peer.peerId);
        directAttempts.delete(peer.peerId);
        audioReceivers.get(peer.peerId)?.close();
        audioReceivers.delete(peer.peerId);
      }
    });
    directTimer = setInterval(connectDirect, 1_000);
    directTimer.unref?.();
  }

  return Object.freeze({
    mode,
    participants: () => [...participants.values()]
      .filter(info => info.receivedAtMs === undefined || Date.now() < presenceExpiresAt(info))
      .map(info => ({ ...info, displayName: speakerName(info.peerId) })),
    transcript: () => mergeUtterances(durableUtterances, liveUtterances).map(u => ({ ...u, displayName: speakerName(u.author) })),
    /** The label for a key: its page member name, an agent's `@handle`, else "Anonymous · <alias>". */
    labelFor: speakerName,
    async postNote({ kind = 'note', text, refUtteranceId }) {
      return session.command('callNoteAdd', {
        callId, kind, text, ...(refUtteranceId ? { refUtteranceId } : {}),
      }, { operationId: crypto.randomUUID() });
    },
    async reply(text, { to = [], inReplyTo } = {}) {
      return session.command('agentMessage', {
        channel: 'chat', to, text, expectReply: false,
        ...(inReplyTo ? { inReplyTo } : {}),
      }, { operationId: crypto.randomUUID() });
    },
    /** The people this agent has a direct link to (mode 'audio'). */
    directPeers: () => [...directLinks.keys()],
    openDataStream(peerId, label, options) {
      const link = directLinks.get(peerId);
      if (!link?.streams?.available) throw Error('PEER_DIRECT_STREAM_UNAVAILABLE');
      return link.streams.open(label, options);
    },
    /** Send audio to everyone this agent has (or later gets) a direct link to. */
    async publishAudio({ sampleRate = 24_000, encodeOpus } = {}) {
      const { createNativeAudioTrack } = await import('@chronolog/peer-session/webrtc-native');
      const track = createNativeAudioTrack();
      publishedTracks.push(track.raw);
      for (const link of directLinks.values()) {
        if (link.media?.available) {
          try { link.media.addTrack(track.raw); } catch {}
        }
      }
      return createRtpAudioPublisher(track, { sampleRate, encodeOpus });
    },
    done: signalLoop,
    async close() {
      if (presenceTimer) { clearInterval(presenceTimer); presenceTimer = null; }
      if (directTimer) { clearInterval(directTimer); directTimer = null; }
      await publishPresence({ force: true, joined: false, mode: 'left' });
      stop.abort(new Error('CALL_FOLLOWER_CLOSED'));
      offStatus?.();
      offChanges?.();
      offPeers?.();
      for (const r of audioReceivers.values()) r.close();
      audioReceivers.clear();
      directLinks.clear();
    },
  });
}
