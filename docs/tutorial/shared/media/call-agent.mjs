// High-level native agent API for following a Tendriller video/audio call:
// - mode: 'transcript' (default) -> zero RTP tracks, exact per-person speaker attribution,
//   works over direct WebRTC, relay fallback, offline catchup, and multi-agent @handles.
// - mode: 'audio' (opt-in) -> holds a direct link to each person in the call (the page's peer
//   mesh, `owner.rtc` of `openNativePage`: Werift in the agent's own process) and receives their
//   audio once they approve it, exposing per-speaker `.rtp`, `.pcm({ sampleRate })`,
//   `.utterances({ vad })`, plus `publishAudio()` and `openDataStream()`.
// The agent is in the call through the page's one presence (its `call` section, read by the room
// with helpers/presence.mjs `callParticipants`), and reads who else is in it the same way.
import { callSignalTopics, mergeUtterances } from '../helpers/call-domain.mjs';
import { parseAddressing, shouldAgentRespond } from '../helpers/agent-requests.mjs';
import { createRtpAudioPublisher, createRtpAudioReceiver } from './native-audio.mjs';
import { callParticipants, presenceOf } from '../helpers/presence.mjs';
import { anonymousLabel, memberLabel } from '../helpers/member-names.mjs';

// A participant who is not (yet) among the page's members re-reads the members at most this often.
const MEMBERS_REFRESH_EVERY_MS = 5_000;
// An attempt at a direct link that failed (their network refuses direct WebRTC even with TURN) is
// tried again after this long, as the call room does.
const DIRECT_RETRY_MS = 15_000;

/**
 * @param {any} session
 * @param {{ callId?: string, handle?: string, mode?: string, roster?: any, rtc?: any, decodeOpus?: any, defaultSampleRate?: number, onUtterance?: any, onAudioTrack?: any, onRosterChange?: any, onDataStream?: any, signal?: AbortSignal }} [options]
 */
export function followCall(session, {
  callId = 'main',
  handle = '',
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
  const presence = presenceOf(session);
  if (!presence) throw Error('followCall needs a page session with presence');

  const stop = new AbortController();
  const lifetime = AbortSignal.any([stop.signal, signal, session.signal].filter(Boolean));
  const myKey = session.identity?.publicKey ?? '';

  let participants = new Map(); // peerId -> callParticipants entry
  const seenUtterances = new Set();
  const liveUtterances = [];
  const audioReceivers = new Map(); // peerId -> receiver
  const directLinks = new Map();    // peerId -> direct peer handle (`rtc.peers()`)
  const held = new Map();           // peerId -> { pending, failedAt, session }
  const publishedTracks = [];       // tracks from publishAudio(), sent on every link
  let durableUtterances = [];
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

  // This agent's `call` section (and who it is): set once, republished by Chronolog while the
  // session is open and withdrawn when it closes
  void presence.set('who', { label: handle ? `@${handle}` : 'Agent', kind: 'agent' }).catch(() => {});
  void presence.set('call', { id: callId, mode, ...(handle ? { handle } : {}) }).catch(() => {});

  // Who else is in the call, from the page's presence
  const readParticipants = async () => {
    participants = new Map(callParticipants(presence.members(), callId).map(info => [info.peerId, info]));
    // A newcomer's name is read before its first utterance is labelled (bounded wait).
    if ([...participants.keys()].some(key => !membersByKey.has(key.toLowerCase())) && Date.now() - membersReadAt >= MEMBERS_REFRESH_EVERY_MS) {
      await Promise.race([refreshMembers(), new Promise(resolve => setTimeout(resolve, 2_000).unref?.())]);
    }
    connectDirect();
    try { onRosterChange?.([...participants.values()]); } catch {}
  };
  const offPresence = presence.onChange(() => { void readParticipants(); });
  void readParticipants();

  // Observe live utterances.
  const signalLoop = (async () => {
    if (!session.signals) return;
    try {
      for await (const frame of session.signals.subscribe({
        topics: [callSignalTopics.final],
        mode: 'all',
        signal: lifetime,
      })) {
        const payload = frame.payload;
        if (!payload || typeof payload !== 'object' || payload.callId !== callId) continue;
        if (frame.topic === callSignalTopics.final && payload.text) {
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
  // Hold a link to each person in the call (they send audio once they approve this agent's), and
  // let it go when they leave.
  function connectDirect() {
    if (mode !== 'audio' || lifetime.aborted) return;
    const now = Date.now();
    // A participant's session in the call: a device's other tabs hold links of their own
    const sessionOf = peerId => participants.get(peerId)?.session ?? null;
    for (const [peerId, hold] of held) {
      if ((participants.has(peerId) && sessionOf(peerId) === hold.session) || hold.pending) continue;
      held.delete(peerId);
      rtc.release?.(peerId, hold.session);
    }
    for (const info of participants.values()) {
      const peerId = info.peerId;
      if (info.kind === 'agent') continue;
      const hold = held.get(peerId);
      if (hold && (hold.pending || hold.failedAt === null || now - hold.failedAt < DIRECT_RETRY_MS)) continue;
      // A participant is dialed at its session in the call
      const next = { pending: true, failedAt: null, session: info.session };
      held.set(peerId, next);
      void Promise.resolve().then(() => rtc.connect(peerId, next.session)).then(() => { next.pending = false; }, () => { next.pending = false; next.failedAt = Date.now(); });
    }
  }
  let directTimer = null;
  if (mode === 'audio') {
    offPeers = rtc.onPeer(({ type, peer }) => {
      if (type === 'connected') {
        // Only the link to the participant's session in the call (not another tab of its device)
        if (peer.peerSession === participants.get(peer.peerId)?.session) attachLink(peer);
      }
      // A replaced link's late `disconnected` must not drop its successor.
      else if (directLinks.get(peer.peerId) === peer) {
        directLinks.delete(peer.peerId);
        audioReceivers.get(peer.peerId)?.close();
        audioReceivers.delete(peer.peerId);
      }
    });
    directTimer = setInterval(connectDirect, 1_000);
    directTimer.unref?.();
  }

  return Object.freeze({
    mode,
    participants: () => [...participants.values()].map(info => ({ ...info, displayName: speakerName(info.peerId) })),
    transcript: () => mergeUtterances(durableUtterances, liveUtterances).map(u => ({ ...u, displayName: speakerName(u.author) })),
    /** The label for a key: its page member name, an agent's `@handle`, else "Anonymous · <alias>". */
    labelFor: speakerName,
    async postNote({ kind = 'note', text, refUtteranceId }) {
      return session.command('callNoteAdd', {
        callId, kind, text, ...(refUtteranceId ? { refUtteranceId } : {}),
      }, { operationId: crypto.randomUUID() });
    },
    /**
     * @param {any} text
     * @param {{ to?: any[], inReplyTo?: any }} [options]
     */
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
    /**
     * Send audio to everyone this agent has (or later gets) a direct link to.
     * @param {{ sampleRate?: number, encodeOpus?: any }} [options]
     */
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
      if (directTimer) { clearInterval(directTimer); directTimer = null; }
      offPresence();
      await presence.set('call', null).catch(() => {});
      for (const [peerId, hold] of held) rtc?.release?.(peerId, hold.session);
      held.clear();
      stop.abort(new Error('CALL_FOLLOWER_CLOSED'));
      offChanges?.();
      offPeers?.();
      for (const r of audioReceivers.values()) r.close();
      audioReceivers.clear();
      directLinks.clear();
    },
  });
}
