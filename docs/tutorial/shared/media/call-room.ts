// WebRTC video/audio + custom binary data streaming + on-device per-person transcription for a
// call on a Tendriller page.
//
// Who is in the call is the page's one presence: each participant's `call` section
// (helpers/presence.ts `callParticipants`), which Chronolog republishes and withdraws with the
// session. Media starts as a direct mesh over the page's peer links (`attachment.rtc`, Chronolog's
// mesh, dialled with the page's ICE policy: STUN, plus TURN within the owner's plan). Past
// MESH_VIDEO_SENDERS people sending video, or when a direct link fails even with TURN, the call
// moves to the SFU (media/sfu-transport.ts) if the page host has one (`peers/ice` says
// `sfuAvailable`). Without an SFU, a person who joins past the cap joins with audio only and is
// told why, and each sender's camera resolution follows how many people receive it.
import type { PeerDataStream, PeerDataStreamOptions } from '@chronolog/peer-session/webrtc';
import type { RegisteredSensorHandle, WakeLockLease } from '@tendriller/core/contract';
import type { PagePresence } from '@tendriller/core/presence';
import type { SignalPayload, SignalSendOptions, SignalSubscribeOptions } from '@tendriller/core/signals';
import type { StreamTranscriber, StreamTranscriptSegment, VoiceModule } from '@tendriller/core/voice';
import { callSignalTopics, mergeUtterances } from '../helpers/call-domain.ts';
import { anonymousLabel, memberLabel } from '../helpers/member-names.ts';
import { callParticipants, presenceOf, type CallParticipant } from '../helpers/presence.ts';
import { createSfuTransport, pageSfuApi, type SfuTransport } from './sfu-transport.ts';
import { createSfuKeyManager, SFU_E2EE_ALGORITHM, supportsSfuE2ee, type SfuE2eeHooks, type SfuE2eeStatus, type SfuKeyManager } from './sfu-e2ee.ts';
import { devicePrincipalId } from './inference-protocol.ts';

/**
 * The media half of a link to one participant; a sender is whatever `addTrack` returned, and each
 * transport's `onTrack` event is its own.
 */
export interface RoomPeerMedia {
  readonly available: boolean;
  addTrack(track: MediaStreamTrack, stream: MediaStream): unknown;
  removeTrack(sender: unknown): void;
  onTrack(listener: (event: { readonly track: unknown; readonly streams: readonly unknown[] }) => void): unknown;
  onNegotiationFailed?(listener: (failure: { readonly failures: number }) => void): unknown;
}

/** A link to one participant: the mesh's, or the SFU's (no data streams). */
export interface RoomPeer {
  peerId: string;
  peerSession?: string | null;
  transportKind?: 'direct' | 'sfu';
  media?: RoomPeerMedia;
  streams?: {
    readonly available: boolean;
    open?(label: string, options?: PeerDataStreamOptions): PeerDataStream;
    onStream?(listener: (stream: PeerDataStream) => void): unknown;
  };
}

export type RoomPeerListener = (event: { readonly type: 'connected' | 'disconnected'; readonly peer: RoomPeer }) => void;

/** The page host's ICE policy status, as far as the call reads it. */
export type IceStatus = { readonly sfuAvailable?: boolean } | null;

/** The page's peer links (`attachment.rtc`), as a call uses them. */
export interface RtcLinks {
  peers: () => readonly RoomPeer[];
  getPeer: (peerId: string, peerSession: string) => RoomPeer | undefined;
  onPeer: (listener: RoomPeerListener) => () => unknown;
  connect: (peerId: string, peerSession: string) => Promise<unknown>;
  release: (peerId: string, peerSession: string) => unknown;
  ice?: () => Promise<IceStatus>;
  iceConfiguration?: () => Promise<RTCConfiguration>;
  onIce?: (listener: (status: IceStatus) => void) => () => unknown;
}

/** What carries a call's media. */
export interface MediaTransport {
  kind: 'direct' | 'sfu';
  peers: () => readonly RoomPeer[];
  getPeer: (peerId: string) => RoomPeer | undefined;
  onPeer: (listener: RoomPeerListener) => () => unknown;
  useSessions?: (sessionOf: (peerId: string) => string | null) => void;
  connect?: (peerId: string) => Promise<unknown>;
  release?: (peerId: string) => unknown;
}

export interface SfuRoomOptions {
  callId: string;
  selfKey: string;
  e2ee?: SfuE2eeHooks | null;
  onAnnounce(): void;
  onUsageLimit(): void;
  onSessionLost(): void;
}

export interface RoomMember {
  principalHex?: string;
  displayName?: string | null;
}

/** The page session, as far as a call uses it. */
export interface RoomSession {
  signal?: AbortSignal;
  readonly identity?: { readonly publicKey: string; readonly id?: string } | null;
  presence?: PagePresence | null;
  members?: () => readonly RoomMember[] | Promise<readonly RoomMember[]>;
  onChange?: (listener: () => void) => () => unknown;
  signals?: {
    send(topic: string, payload: SignalPayload, options?: SignalSendOptions): Promise<unknown>;
    subscribe(options?: SignalSubscribeOptions): AsyncIterable<{ readonly topic: string; readonly payload: unknown; readonly authorId: string }>;
  } | null;
  command?: (name: string, input: unknown, options: { operationId: string }) => Promise<unknown>;
}

/** One thing said in the call; `author` is the speaker's device key. */
export interface CallUtterance {
  utteranceId: string;
  callId: string;
  author: string;
  displayName?: string;
  seq: number;
  text: string;
  startedAtMs: number;
  endedAtMs: number;
  language?: string;
  persisted?: boolean;
}

export interface RoomParticipant {
  peerId: string;
  displayName: string;
  kind: 'agent' | 'human';
  handle: string | null;
  mode: CallParticipant['mode'];
  joined: boolean;
  muted: boolean;
  cameraOn: boolean;
  screenSharing: boolean;
  speaking: boolean;
  transportKind: 'sfu' | 'direct' | 'failed' | 'connecting';
  mediaAvailable: boolean;
  negotiationFailures: number;
  stream: MediaStream | null;
  audioApproved: boolean;
}

export type DataListener = (message: { peerId: string; data: Uint8Array | string }) => unknown;
type DataChannel = PeerDataStream & { _pendingOutgoing?: (Uint8Array | string)[] };
export type TranscriptSegment = Pick<StreamTranscriptSegment, 'utteranceId' | 'text' | 'startedAtMs' | 'endedAtMs' | 'language'>;

/** What `snapshot()` answers and `onChange` hears. */
export interface MediaRoomSnapshot {
  callId: string;
  joined: boolean;
  selfKey: string;
  displayName: string;
  namesKey: string;
  audioEnabled: boolean;
  videoEnabled: boolean;
  screenSharing: boolean;
  speakingLevel: number;
  savingTranscript: boolean;
  localStream: MediaStream | null;
  screenStream: MediaStream | null;
  transportKind: 'sfu' | 'direct';
  sfuAvailable: boolean;
  sfuStopped: 'usage' | 'failed' | 'e2ee_unsupported' | null;
  e2ee: SfuE2eeStatus;
  notice: { code: 'mesh_full'; message: string } | null;
  participants: RoomParticipant[];
  agents: RoomParticipant[];
  humans: RoomParticipant[];
  transcript: (CallUtterance & { displayName: string })[];
}

export interface CreateMediaRoomOptions {
  runtime?: Window['tendril'];
  session?: RoomSession;
  attachment?: { readonly rtc?: RtcLinks | null } | null;
  callId?: string;
  direct?: MediaTransport | null;
  createSfu?: ((options: SfuRoomOptions) => SfuTransport) | null;
  iceStatus?: (() => IceStatus | Promise<IceStatus>) | null;
  onIceStatus?: ((listener: (status: IceStatus) => void) => () => unknown) | null;
  meshVideoSenders?: number;
  transcription?: 'model' | 'off' | ((input: { samples: Float32Array; language: string; signal: AbortSignal }) => Promise<string>);
  language?: string;
  persistTranscript?: boolean;
  agentAudio?: 'ask' | 'allow' | 'deny';
  /** End-to-end encryption policy for SFU media (`required` fails closed on private pages; `optional` encrypts when supported; `off` disables). */
  e2ee?: 'required' | 'optional' | 'off';
  allowSyntheticGesture?: boolean;
  resendAfterMs?: number;
  loadVoice?: () => Promise<VoiceModule>;
  onChange?: (snapshot: Readonly<MediaRoomSnapshot>) => unknown;
  onUtterance?: (utterance: CallUtterance) => unknown;
  onAgentAudioRequest?: (request: { agentKey: string; handle: string | null; mode: CallParticipant['mode'] }) => unknown;
}

interface RemoteMedia {
  peer: RoomPeer;
  stream: MediaStream;
  /** maps a track to its stream id */
  tracks: Map<MediaStreamTrack, string | null>;
}

interface StreamSpec {
  options: PeerDataStreamOptions;
  listeners: Set<DataListener>;
  /** by peer id */
  channels: Map<string, DataChannel>;
}

/** People sending video a direct mesh carries; past this many the call needs the SFU. */
export const MESH_VIDEO_SENDERS = 6;

/**
 * The direct mesh: the page's peer links (`attachment.rtc`). `connect(peer)` holds a link to a
 * participant (resolves once it is open, rejects when it could not be made even with TURN) and
 * `release(peer)` lets it go back to the mesh. A device's tabs share its key but each hold their
 * own links: `useSessions(sessionOf)` names the session in the call for each participant (from its
 * presence member), and every call then addresses that session's link, not another tab's.
 */
export function createDirectTransport(rtc: RtcLinks | null | undefined): MediaTransport {
  if (typeof rtc?.connect !== 'function') throw Error('DIRECT_MEDIA_TRANSPORT_REQUIRES_ATTACHMENT_RTC');
  let sessionOf: (peerId: string) => string | null = () => null;
  const sessionFor = (peerId: string) => { try { return sessionOf(peerId) ?? null; } catch { return null; } };
  // Only the link to the participant's session in the call is the call's (not another tab of its device)
  const ours = (peer: RoomPeer) => { const session = sessionFor(peer.peerId); return session !== null && peer.peerSession === session; };
  const held = new Map<string, string>(); // peerId -> the session its hold was asked for (released with the same)
  return Object.freeze({
    kind: 'direct',
    useSessions(fn: (peerId: string) => string | null) { sessionOf = typeof fn === 'function' ? fn : () => null; },
    peers: () => rtc.peers().filter(ours),
    getPeer: (peerId: string) => { const session = sessionFor(peerId); return session === null ? undefined : rtc.getPeer(peerId, session); },
    onPeer: (listener: RoomPeerListener) => rtc.onPeer(event => { if (ours(event.peer)) listener(event); }),
    // A participant whose session the call doesn't know yet (its presence hasn't arrived) is not dialed
    connect: async (peerId: string) => {
      const session = sessionFor(peerId);
      if (session === null) throw Object.assign(Error('This participant has no session in the call yet'), { code: 'CALL_SESSION_UNKNOWN' });
      held.set(peerId, session);
      return rtc.connect(peerId, session);
    },
    release: async (peerId: string) => {
      const session = held.get(peerId);
      held.delete(peerId);
      if (session !== undefined) return rtc.release(peerId, session);
    },
  });
}

// A direct link that could not be made is asked for again after this long while the call has no SFU.
const DIRECT_RETRY_MS = 15_000;
// A participant's speaking indicator goes into its presence at most this often.
const SPEAKING_EVERY_MS = 1_500;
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

/** Camera constraints for a sender whose video `peerCount` devices (itself included) receive. */
export function adaptiveVideoConstraints(peerCount: number) {
  if (peerCount <= 2) return { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
  if (peerCount <= 4) return { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24 } };
  return { width: { ideal: 480 }, height: { ideal: 360 }, frameRate: { ideal: 15 } };
}

export function createMediaRoom({
  runtime = globalThis.window?.tendril,
  session,
  attachment,
  callId = 'main',
  direct = attachment?.rtc ? createDirectTransport(attachment.rtc) : null,
  // The SFU, made when the call moves to it (`sfuAvailable` first)
  createSfu = attachment?.rtc
    ? (options: SfuRoomOptions) => createSfuTransport({
        api: pageSfuApi(runtime?.identity?.base),
        iceConfiguration: () => attachment.rtc!.iceConfiguration!(),
        ...options,
      })
    : null,
  // The page host's ICE policy status (`{ sfuAvailable, turn, error }`) and its changes
  iceStatus = attachment?.rtc?.ice ? () => attachment.rtc!.ice!() : null,
  onIceStatus = attachment?.rtc?.onIce ? (listener: (status: IceStatus) => void) => attachment.rtc!.onIce!(listener) : null,
  meshVideoSenders = MESH_VIDEO_SENDERS,
  transcription = 'model',
  language,
  persistTranscript = false,
  agentAudio = 'ask',
  e2ee,
  allowSyntheticGesture = false,
  resendAfterMs = RESEND_AFTER_MS,
  loadVoice = () => (typeof runtime?.loadVoice === 'function' ? runtime.loadVoice() : import(runtime!.assetUrl('voice.mjs'))),
  onChange,
  onUtterance,
  onAgentAudioRequest,
}: CreateMediaRoomOptions = {}) {
  if (!session) throw Error('createMediaRoom requires a Chronolog session');
  const stop = new AbortController();
  const lifetime = AbortSignal.any([stop.signal, ...(session.signal ? [session.signal] : [])]);
  const rawMyKey = session.identity?.id ?? session.identity?.publicKey ?? '';
  let myKey = rawMyKey;
  const isSelf = (key: string | null | undefined) => Boolean(key) && (key === myKey || key === rawMyKey);
  const myKeyReady = /^[0-9a-f]{3904}$/u.test(rawMyKey)
    ? devicePrincipalId(rawMyKey).then(id => { myKey = id; readParticipants(); emitChange(); return id; }).catch(() => rawMyKey)
    : Promise.resolve(rawMyKey);
  const presence = presenceOf(session);

  let joined = false;
  let audioEnabled = false;
  let videoEnabled = false;
  let screenSharing = false;
  let savingTranscript = Boolean(persistTranscript);
  let speakingLevel = 0;
  let seq = 0;

  let localStream: MediaStream | null = null;
  let screenStream: MediaStream | null = null;
  let transcriber: StreamTranscriber | null = null;
  let micSensorHandle: RegisteredSensorHandle | null | undefined = null;
  let camSensorHandle: RegisteredSensorHandle | null | undefined = null;
  let screenSensorHandle: RegisteredSensorHandle | null | undefined = null;
  let wakeLockLease: WakeLockLease | null = null;

  // Per peer, the direct link (tab peer handle) the state belongs to. A peer can reconnect
  // over a new link before the old one reports `disconnected`: state of another link is never
  // reused for, or deleted by, the current one.
  /** by peer id */
  const peerSenders = new Map<string, { peer: RoomPeer; audio?: unknown; video?: unknown; screen?: unknown }>();
  /** by peer id */
  const remoteMedia = new Map<string, RemoteMedia>();
  // The call's other participants, from the page's presence
  /** by peer id */
  let participants = new Map<string, Readonly<CallParticipant>>();
  const infoOf = (peerId: string) => participants.get(peerId) ?? null;
  // Media and streams go to the session in the call, not to another tab of the participant's device
  direct?.useSessions?.(peerId => infoOf(peerId)?.session ?? null);
  // The SFU, once the call moved to it; `sfuStatus` is the page host's ICE policy status
  let sfu: SfuTransport | null = null;
  let sfuE2ee: SfuKeyManager | null = null;
  let enteringSfu = false;
  let sfuStatus: IceStatus = null;
  let sfuStopped: 'usage' | 'failed' | 'e2ee_unsupported' | null = null;
  const sessionDomains = (session as { domains?: readonly { privacy?: { content?: string } }[]; session?: { domains?: readonly { privacy?: { content?: string } }[] } }).domains
    ?? (session as { session?: { domains?: readonly { privacy?: { content?: string } }[] } }).session?.domains;
  const isPrivatePage = Boolean(runtime?.privateApp)
    || Boolean((runtime?.identity as { private?: unknown } | undefined)?.private)
    || Boolean((session as { private?: unknown }).private)
    || (Array.isArray(sessionDomains) && sessionDomains.some(d => Boolean(d?.privacy?.content) && d.privacy?.content !== 'public'));
  const e2eeMode: 'required' | 'optional' | 'off' = e2ee ?? (isPrivatePage ? 'required' : 'optional');
  const e2eeRequired = e2eeMode === 'required';
  const e2eeCaps = supportsSfuE2ee();
  const e2eeWanted = e2eeMode !== 'off' && (e2eeRequired || e2eeCaps.supported);
  // Why this device sends audio only, when it does: the mesh was full and the page has no SFU
  let notice: { code: 'mesh_full'; message: string } | null = null;
  const sfuAvailable = () => sfuStatus?.sfuAvailable === true && sfuStopped === null && typeof createSfu === 'function' && (!e2eeRequired || e2eeCaps.supported);
  /** The transport that carries media between this device and `peerId`: the SFU once both are on it. */
  const routeOf = (peerId: string) => (sfu && infoOf(peerId)?.sfu ? sfu : direct);
  const getPeer = (peerId: string): RoomPeer | undefined => routeOf(peerId)?.getPeer(peerId);
  const peersNow = (): RoomPeer[] => [...new Set([...(direct?.peers() ?? []), ...(sfu?.peers() ?? [])])];
  const approvedAudioAgents = new Set<string>();
  const deniedAudioAgents = new Set<string>();
  const liveUtterances: CallUtterance[] = [];
  let durableUtterances: CallUtterance[] = [];
  const listeners = new Set<(snapshot: Readonly<MediaRoomSnapshot>) => unknown>();
  /** by label; `channels` by peer id */
  const dataStreamSpecs = new Map<string, StreamSpec>();

  // Speakers are named by the page's members (`session.members()[].displayName`, the name each
  // person chose), never by what a presence signal claims: members without a name show as
  // "Anonymous · <alias>", agents without one by their handle.
  /** by lowercase key */
  let membersByKey = new Map<string, RoomMember>();
  let namesKey = '';
  let membersReadAt = 0;
  let membersReading: Promise<void> | null = null;
  const labelFor = (key: string | null | undefined, { handle }: { handle?: string | null } = {}) => {
    const k = String(key ?? '').toLowerCase();
    const member = membersByKey.get(k) ?? (isSelf(key) ? membersByKey.get(rawMyKey.toLowerCase()) : undefined);
    const at = handle ? `@${handle}` : null;
    return member ? memberLabel(member, { handle: at }) : at ?? anonymousLabel(key);
  };
  const refreshMembers = () => {
    if (lifetime.aborted || typeof session.members !== 'function') return Promise.resolve();
    membersReadAt = Date.now();
    return membersReading ??= (async () => {
      try {
        // In-process sessions return the list; attached owners forward a promise.
        const members = await session.members?.();
        if (!Array.isArray(members) || lifetime.aborted) return;
        const next = new Map<string, RoomMember>();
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
  const refreshMembersFor = (key: string) => {
    if (!membersByKey.has(String(key ?? '').toLowerCase()) && Date.now() - membersReadAt >= MEMBERS_REFRESH_EVERY_MS) void refreshMembers();
  };
  const offMembers = typeof session.onChange === 'function' ? session.onChange(() => { void refreshMembers(); }) : null;

  const emitChange = () => {
    const snap = snapshot();
    try { onChange?.(snap); } catch {}
    for (const fn of listeners) { try { fn(snap); } catch {} }
  };

  // Media goes only to participants in the call: a peer whose presence has not arrived yet (it
  // may be an agent that has not asked for audio), or who left, gets none until it is joined.
  const inCall = (info: Readonly<CallParticipant> | null) => Boolean(info);
  const agentApproved = (peerId: string) => agentAudio === 'allow' || approvedAudioAgents.has(peerId);

  const shouldSendAudioTo = (peerId: string) => {
    const info = infoOf(peerId);
    if (!info || !inCall(info)) return false;
    if (info.kind !== 'agent') return true;
    if (info.mode === 'transcript') return false;
    if (info.mode === 'audio' || info.mode === 'av') {
      if (agentAudio === 'allow' || approvedAudioAgents.has(peerId)) return true;
      if (agentAudio === 'deny' || deniedAudioAgents.has(peerId)) return false;
      return false;
    }
    return false;
  };

  const shouldSendVideoTo = (peerId: string) => {
    const info = infoOf(peerId);
    if (!info || !inCall(info)) return false;
    // An agent sees video only in 'av' mode, with the same explicit approval as audio.
    if (info.kind === 'agent') return info.mode === 'av' && agentApproved(peerId) && !deniedAudioAgents.has(peerId);
    return true;
  };

  const syncTracksToPeer = (peer: RoomPeer | undefined) => {
    if (!peer?.media?.available) return;
    let entry = peerSenders.get(peer.peerId);
    // A peer's media moved to another transport (the SFU, or back): the old link's senders go
    if (entry && entry.peer !== peer && getPeer(peer.peerId) === peer) {
      for (const kind of ['audio', 'video', 'screen'] as const) if (entry[kind]) { try { entry.peer.media?.removeTrack(entry[kind]); } catch {} }
      entry = undefined;
    }
    if (getPeer(peer.peerId) !== peer) return;
    if (!entry) peerSenders.set(peer.peerId, entry = { peer });

    const audioTrack = joined ? localStream?.getAudioTracks()[0] ?? null : null;
    const videoTrack = joined ? localStream?.getVideoTracks()[0] ?? null : null;
    const screenTrack = joined ? screenStream?.getVideoTracks()[0] ?? null : null;

    // A track exists only while its stream does.
    if (audioTrack && shouldSendAudioTo(peer.peerId)) {
      if (!entry.audio) {
        try { entry.audio = peer.media.addTrack(audioTrack, localStream!); } catch {}
      }
    } else if (entry.audio) {
      try { peer.media.removeTrack(entry.audio); } catch {}
      entry.audio = undefined;
    }

    if (videoTrack && shouldSendVideoTo(peer.peerId)) {
      if (!entry.video) {
        try { entry.video = peer.media.addTrack(videoTrack, localStream!); } catch {}
      }
    } else if (entry.video) {
      try { peer.media.removeTrack(entry.video); } catch {}
      entry.video = undefined;
    }

    if (screenTrack && shouldSendVideoTo(peer.peerId)) {
      if (!entry.screen) {
        try { entry.screen = peer.media.addTrack(screenTrack, screenStream!); } catch {}
      }
    } else if (entry.screen) {
      try { peer.media.removeTrack(entry.screen); } catch {}
      entry.screen = undefined;
    }
  };

  const videoReceivers = () => [...participants.values()].filter(info => info.kind !== 'agent' || shouldSendVideoTo(info.peerId)).length + 1;
  let appliedReceivers = 0;
  const syncAllPeers = () => {
    // The camera's resolution follows how many devices receive it
    const camTrack = localStream?.getVideoTracks()[0];
    const receivers = videoReceivers();
    if (camTrack && typeof camTrack.applyConstraints === 'function' && receivers !== appliedReceivers) {
      appliedReceivers = receivers;
      void camTrack.applyConstraints(adaptiveVideoConstraints(receivers)).catch(() => {});
    }
    for (const peer of peersNow()) syncTracksToPeer(peer);
  };

  // The tile shows one MediaStream per peer holding the tracks that are live right now: a
  // track whose sender stopped (screen share ended, a link replaced) is muted and leaves the
  // stream, so the tile's video element never selects a dead track. Camera video comes before
  // the screen share (the sender names its screen stream in its presence).
  const rebuildRemoteStream = (peerId: string) => {
    const media = remoteMedia.get(peerId);
    if (!media) return;
    const screenStreamId = infoOf(peerId)?.screenStreamId ?? null;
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

  const lastResendRequest = new Map<string, number>(); // peerId -> ms
  const lastResend = new Map<string, number>(); // peerId -> ms
  /** Ask `peer` to send its tracks again on fresh transceivers (at most once per RESEND_EVERY_MS). */
  const requestResend = (peer: RoomPeer) => {
    if (lifetime.aborted || !joined) return;
    if (getPeer(peer.peerId) !== peer || !inCall(infoOf(peer.peerId))) return;
    const now = Date.now();
    if (now - (lastResendRequest.get(peer.peerId) ?? -Infinity) < RESEND_EVERY_MS) return;
    lastResendRequest.set(peer.peerId, now);
    void session.signals?.send(callSignalTopics.mediaResend, { callId, to: peer.peerId, atMs: now }, { ttlMs: 10_000, signal: lifetime }).catch(() => {});
  };
  const watchTrackStart = (peer: RoomPeer, track: MediaStreamTrack) => {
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
  const resendTo = (peerId: string) => {
    const peer = getPeer(peerId);
    const entry = peerSenders.get(peerId);
    if (!peer || !entry || entry.peer !== peer) return;
    const now = Date.now();
    if (now - (lastResend.get(peerId) ?? -Infinity) < RESEND_EVERY_MS) return;
    lastResend.set(peerId, now);
    for (const kind of ['audio', 'video', 'screen'] as const) {
      if (entry[kind]) { try { peer.media?.removeTrack(entry[kind]); } catch {} }
    }
    peerSenders.set(peerId, { peer });
    syncTracksToPeer(peer);
  };

  /** by peer id */
  const negotiationFailures = new Map<string, { peer: RoomPeer; failures: number }>();
  const attachedPeers = new WeakSet<RoomPeer>();
  const attachIncomingPeer = (peer: RoomPeer | null | undefined) => {
    if (!peer || attachedPeers.has(peer)) return;
    attachedPeers.add(peer);
    if (peer.media?.available && typeof peer.media.onNegotiationFailed === 'function') {
      peer.media.onNegotiationFailed(({ failures }) => {
        if (lifetime.aborted || getPeer(peer.peerId) !== peer) return;
        negotiationFailures.set(peer.peerId, { peer, failures });
        if (joined && failures >= RESEND_AFTER_STALLS) resendTo(peer.peerId);
        emitChange();
      });
    }
    if (peer.media?.available) {
      peer.media.onTrack(({ track: rawTrack, streams: rawStreams }) => {
        const track = rawTrack as MediaStreamTrack | undefined;
        const streams = rawStreams as readonly MediaStream[] | undefined;
        if (!track) return;
        let media = remoteMedia.get(peer.peerId);
        if (!media || media.peer !== peer) remoteMedia.set(peer.peerId, media = { peer, stream: new MediaStream(), tracks: new Map() });
        if (!media.tracks.has(track)) {
          media.tracks.set(track, streams?.[0]?.id ?? null);
          if (track.muted) watchTrackStart(peer, track);
          const tracks = media.tracks, link = media;
          const refresh = () => {
            if (remoteMedia.get(peer.peerId) !== link) return;
            if (track.readyState === 'ended') tracks.delete(track);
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
      // An available controller has both `onStream` and `open`.
      peer.streams.onStream?.(stream => {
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
            const ch = peer.streams.open!(label, spec.options);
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

  const onLink = (transport: MediaTransport | null): RoomPeerListener => ({ type, peer }) => {
    if (type === 'connected') attachIncomingPeer(peer);
    else {
      // Only the link this state belongs to may retire it (a replacement may already be up).
      if (peerSenders.get(peer.peerId)?.peer === peer) peerSenders.delete(peer.peerId);
      if (remoteMedia.get(peer.peerId)?.peer === peer) remoteMedia.delete(peer.peerId);
      if (transport === routeOf(peer.peerId)) for (const spec of dataStreamSpecs.values()) spec.channels.delete(peer.peerId);
      emitChange();
    }
  };
  const offDirect = direct?.onPeer(onLink(direct));
  let offSfu: (() => unknown) | null = null;

  // This device's `call` section of the page's presence, while joined
  let speakingPublishedAt = 0;
  let speakingTimer: ReturnType<typeof setTimeout> | null = null;
  const publishPresence = () => {
    if (lifetime.aborted || !presence) return Promise.resolve();
    const announcement = sfu?.announcement() ?? null;
    const e2eeKey = sfuE2ee?.publicKeyHex() ?? null;
    return presence.set('call', joined ? {
      id: callId,
      mode: localStream?.getVideoTracks().length ? 'av' : 'audio',
      muted: !audioEnabled,
      camera: videoEnabled,
      ...(screenStream ? { screen: screenStream.id } : {}),
      speaking: speakingLevel > 0.08,
      saving: savingTranscript,
      ...(announcement ? { sfu: announcement } : {}),
      ...(e2eeKey ? { e2eeKey } : {}),
    } : null).catch(() => { /* Offline: Chronolog republishes when it can */ });
  };
  const publishSpeaking = () => {
    if (speakingTimer) return;
    const wait = Math.max(0, speakingPublishedAt + SPEAKING_EVERY_MS - Date.now());
    speakingTimer = setTimeout(() => { speakingTimer = null; speakingPublishedAt = Date.now(); void publishPresence(); }, wait);
    speakingTimer.unref?.();
  };

  // The SFU: entered past the mesh's video cap or after a direct link failed, if the page has one
  const videoSenders = () => [...participants.values()].filter(info => info.mode === 'av').length + (joined && localStream?.getVideoTracks().length ? 1 : 0);
  /** peer id to the ms of the failed attempt */
  const directFailed = new Map<string, number>();
  const wantsSfu = () => joined && sfuAvailable()
    && (videoSenders() > meshVideoSenders || directFailed.size > 0 || [...participants.values()].some(info => info.sfu));
  const enterSfu = () => {
    if (sfu || enteringSfu) return;
    if (e2eeRequired && !e2eeCaps.supported && sfuStatus?.sfuAvailable === true) {
      if (sfuStopped !== 'e2ee_unsupported') {
        sfuStopped = 'e2ee_unsupported';
        emitChange();
      }
      return;
    }
    if (!wantsSfu()) return;
    enteringSfu = true;
    const startTransport = () => {
      enteringSfu = false;
      if (lifetime.aborted || !joined || sfu || !wantsSfu()) return;
      sfu = createSfu!({ // `sfuAvailable` checked it
        callId, selfKey: myKey,
        ...(sfuE2ee ? { e2ee: sfuE2ee.hooks } : {}),
        onAnnounce: () => { void publishPresence(); },
        onUsageLimit: () => { void leaveSfu('usage'); },
        onSessionLost: () => { void leaveSfu('failed'); },
      });
      offSfu = sfu.onPeer(onLink(sfu));
      void sfu.start().catch(() => leaveSfu('failed'));
      sfu.follow([...participants.values()]);
      emitChange();
    };
    if (e2eeWanted && !sfuE2ee) {
      const manager = createSfuKeyManager({
        callId,
        selfKey: myKey,
        required: e2eeRequired,
        sendKeySignal: payload => session.signals?.send(callSignalTopics.sfuE2eeKey, payload as unknown as SignalPayload, { ttlMs: 30_000, signal: lifetime }) ?? Promise.resolve(),
        sendWantSignal: payload => session.signals?.send(callSignalTopics.sfuE2eeWant, payload as unknown as SignalPayload, { ttlMs: 15_000, signal: lifetime }) ?? Promise.resolve(),
        onEpochChange: () => emitChange(),
      });
      sfuE2ee = manager;
      void manager.init().then(async () => {
        if (lifetime.aborted || sfuE2ee !== manager) { enteringSfu = false; return; }
        await publishPresence();
        await manager.syncParticipants([...participants.values()]);
        startTransport();
      }).catch(() => {
        enteringSfu = false;
        if (e2eeRequired) void leaveSfu('failed');
        else { sfuE2ee?.dispose(); sfuE2ee = null; startTransport(); }
      });
      return;
    }
    startTransport();
  };
  async function leaveSfu(reason: 'usage' | 'failed' | 'e2ee_unsupported' | null) {
    enteringSfu = false;
    if (!sfu && !sfuE2ee) return;
    const old = sfu;
    sfu = null;
    sfuE2ee?.dispose();
    sfuE2ee = null;
    if (reason) sfuStopped = reason;
    offSfu?.(); offSfu = null;
    for (const [peerId, entry] of peerSenders) if (entry.peer.transportKind === 'sfu') peerSenders.delete(peerId);
    for (const [peerId, media] of remoteMedia) if (media.peer.transportKind === 'sfu') remoteMedia.delete(peerId);
    await old?.dispose().catch(() => {});
    if (joined) { await publishPresence(); connectDirect(); syncAllPeers(); }
    emitChange();
  }

  // While joined, hold a direct link to every participant this device exchanges media with over
  // the mesh, and let it go when they leave; a link that could not be made even with TURN counts
  // toward moving to the SFU, and is asked for again after DIRECT_RETRY_MS meanwhile.
  const held = new Set<string>();
  const wantsDirect = (info: Readonly<CallParticipant>) => routeOf(info.peerId) === direct && (info.kind !== 'agent' || info.mode === 'transcript' || shouldSendAudioTo(info.peerId));
  function connectDirect() {
    if (typeof direct?.connect !== 'function') return;
    const now = Date.now();
    for (const peerId of [...held]) {
      const info = infoOf(peerId);
      if (joined && info && wantsDirect(info)) continue;
      held.delete(peerId);
      directFailed.delete(peerId);
      direct.release?.(peerId);
    }
    if (!joined) return;
    for (const info of participants.values()) {
      const peerId = info.peerId;
      if (held.has(peerId) || !wantsDirect(info)) continue;
      if (now - (directFailed.get(peerId) ?? -Infinity) < DIRECT_RETRY_MS) continue;
      held.add(peerId);
      void Promise.resolve().then(() => direct.connect?.(peerId)).then(() => { directFailed.delete(peerId); emitChange(); }, () => {
        held.delete(peerId);
        directFailed.set(peerId, Date.now());
        enterSfu();
        emitChange();
      });
    }
  }
  // A participant whose presence says its camera is on but whose video has not played here for
  // resendAfterMs (a renegotiated or re-added transceiver whose receiver stays muted, which fires
  // no new track event) is asked to send again, like a track that never started.
  /** peer id to ms */
  const videoMissingSince = new Map<string, number>();
  const checkMissingVideo = () => {
    const now = Date.now();
    for (const info of joined ? participants.values() : []) {
      const peer = getPeer(info.peerId);
      const live = [...(remoteMedia.get(info.peerId)?.tracks.keys() ?? [])].some(track => track.kind === 'video' && !track.muted && track.readyState !== 'ended');
      if (!info.cameraOn || info.mode !== 'av' || peer?.transportKind === 'sfu' || !peer?.media?.available || live) { videoMissingSince.delete(info.peerId); continue; }
      const since = videoMissingSince.get(info.peerId);
      if (since === undefined) { videoMissingSince.set(info.peerId, now); continue; }
      if (now - since >= resendAfterMs) { videoMissingSince.set(info.peerId, now); requestResend(peer); }
    }
    if (!joined) videoMissingSince.clear();
  };
  const tick = () => {
    if (lifetime.aborted) return;
    checkMissingVideo();
    connectDirect();
  };
  const rosterTimer = setInterval(tick, 1_000);
  rosterTimer.unref?.();

  // The call's participants from the page's presence: joining, leaving or changing mode decides
  // what each is sent, and who asks for audio.
  const readParticipants = () => {
    const previous = participants;
    participants = new Map(callParticipants(presence?.members() ?? [], callId).map(info => [info.peerId, info]));
    for (const info of participants.values()) {
      const prev = previous.get(info.peerId);
      refreshMembersFor(info.peerId);
      if (info.screenStreamId !== prev?.screenStreamId) rebuildRemoteStream(info.peerId);
      if (info.kind === 'agent' && (info.mode === 'audio' || info.mode === 'av') && prev?.mode !== info.mode
        && agentAudio === 'ask' && !approvedAudioAgents.has(info.peerId) && !deniedAudioAgents.has(info.peerId)) {
        try { onAgentAudioRequest?.({ agentKey: info.peerId, handle: info.handle, mode: info.mode }); } catch {}
      }
    }
    // A link that opened before its participant's session was known (a mesh neighbour, or the
    // session the call moved to) was not the call's when it was announced: attach it now, or its
    // media and streams never reach this device
    for (const peer of direct?.peers() ?? []) attachIncomingPeer(peer);
    sfu?.follow([...participants.values()]);
    if (sfuE2ee) void sfuE2ee.syncParticipants([...participants.values()]).catch(() => {});
    enterSfu();
    connectDirect();
    syncAllPeers();
    emitChange();
  };
  const offPresence = presence?.onChange(readParticipants) ?? null;
  // The page host's ICE policy says whether it has an SFU
  const adoptIce = (status: IceStatus) => { sfuStatus = status ?? null; enterSfu(); emitChange(); };
  const offIce = onIceStatus?.(adoptIce) ?? null;
  if (iceStatus) void Promise.resolve().then(iceStatus).then(adoptIce, () => {});

  // Live transcripts and resend requests over session.signals.
  const signalLoop = (async () => {
    if (!session.signals) return;
    try {
      for await (const frame of session.signals.subscribe({
        topics: [callSignalTopics.final, callSignalTopics.mediaResend, callSignalTopics.sfuE2eeKey, callSignalTopics.sfuE2eeWant],
        mode: 'all',
        signal: lifetime,
      })) {
        if (!frame.payload || typeof frame.payload !== 'object') continue;
        if (frame.topic === callSignalTopics.sfuE2eeKey) {
          const mgr = sfuE2ee as SfuKeyManager | null;
          if (!isSelf(frame.authorId) && mgr) void mgr.handleKeySignal(frame.authorId, frame.payload).catch(() => {});
          continue;
        }
        if (frame.topic === callSignalTopics.sfuE2eeWant) {
          const mgr = sfuE2ee as SfuKeyManager | null;
          if (!isSelf(frame.authorId) && mgr) void mgr.handleKeyWant(frame.authorId, frame.payload).catch(() => {});
          continue;
        }
        // Another participant's signal: each field is checked or coerced where it is used.
        const payload = frame.payload as {
          callId?: unknown; to?: unknown; utteranceId?: unknown; seq?: unknown; text?: unknown;
          startedAtMs?: unknown; endedAtMs?: unknown; language?: unknown;
        };
        if (frame.topic === callSignalTopics.mediaResend) {
          if (payload.callId === callId && isSelf(String(payload.to ?? '')) && !isSelf(frame.authorId) && joined) resendTo(frame.authorId);
        } else if (frame.topic === callSignalTopics.final) {
          if (payload.callId !== callId || !payload.text) continue;
          const utterance = {
            utteranceId: String(payload.utteranceId ?? crypto.randomUUID()),
            callId,
            author: frame.authorId,
            displayName: labelFor(frame.authorId, { handle: infoOf(frame.authorId)?.handle }),
            seq: typeof payload.seq === 'number' ? payload.seq : 0,
            text: String(payload.text),
            startedAtMs: Number(payload.startedAtMs) || Date.now(),
            endedAtMs: Number(payload.endedAtMs) || Date.now(),
            language: typeof payload.language === 'string' ? payload.language : undefined,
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

  const handleLocalSegment = async (segment: TranscriptSegment) => {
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
      }, { operationId: `background.utterance:${utterance.utteranceId}` }).catch(() => {});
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
    notice = null;
    clearTimeout(speakingTimer ?? undefined); speakingTimer = null;
    await stopHardware();
    connectDirect();
    await leaveSfu(null);
    await publishPresence();
    emitChange();
  };

  const offSensors = runtime?.on?.('sensors_stopped', () => { void leave(); });
  const onPageHide = () => { void leave(); };
  globalThis.window?.addEventListener?.('pagehide', onPageHide);

  const join = async (
    event: { readonly isTrusted?: boolean } | null | undefined,
    { audio = true, video = true, deviceIds }: { audio?: boolean; video?: boolean; deviceIds?: { audio?: string; video?: string } | null } = {},
  ) => {
    await myKeyReady;
    if (!allowSyntheticGesture && event && event.isTrusted !== true) {
      throw Error('Joining a call with camera/microphone requires a trusted user gesture.');
    }
    if (joined) return snapshot();
    void refreshMembers();
    // Past the mesh's video cap and without an SFU, join with audio only (and say so)
    if (video && !sfuAvailable() && [...participants.values()].filter(info => info.mode === 'av').length >= meshVideoSenders) {
      video = false;
      notice = { code: 'mesh_full', message: `This call already has ${meshVideoSenders} people sending video, the most direct connections carry, and this page has no SFU for more. You joined with audio only; you still see and hear everyone.` };
    }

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
            ...adaptiveVideoConstraints(videoReceivers()),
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
      syncAllPeers();
      await publishPresence();
      enterSfu();
      connectDirect();

      // Start continuous on-device per-person transcription on the local AEC mic track.
      if (audioEnabled && transcription !== 'off' && localStream) {
        try {
          const voiceMod = await loadVoice();
          if (typeof voiceMod?.createStreamTranscriber === 'function' && joined) {
            transcriber = voiceMod.createStreamTranscriber(runtime, {
              stream: localStream,
              language,
              ...(typeof transcription === 'function' ? { transcribe: transcription } : {}),
              onSegment: (segment: TranscriptSegment) => { void handleLocalSegment(segment); },
              onLevel: (level: number) => {
                const wasSpeaking = speakingLevel > 0.08;
                speakingLevel = level;
                if ((level > 0.08) !== wasSpeaking) { publishSpeaking(); emitChange(); }
              },
            });
            void transcriber?.start().catch(() => {});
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

  const setAudioEnabled = (enabled: boolean) => {
    audioEnabled = Boolean(enabled);
    for (const track of localStream?.getAudioTracks() ?? []) track.enabled = audioEnabled;
    if (audioEnabled) transcriber?.resume(); else transcriber?.pause();
    void publishPresence();
    emitChange();
  };

  const setVideoEnabled = (enabled: boolean) => {
    videoEnabled = Boolean(enabled);
    for (const track of localStream?.getVideoTracks() ?? []) track.enabled = videoEnabled;
    void publishPresence();
    emitChange();
  };

  const startScreenShare = async (event?: { readonly isTrusted?: boolean } | null) => {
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

  const approveAgentAudio = (agentKey: string, allow: boolean) => {
    if (allow) { approvedAudioAgents.add(agentKey); deniedAudioAgents.delete(agentKey); }
    else { deniedAudioAgents.add(agentKey); approvedAudioAgents.delete(agentKey); }
    connectDirect();
    const peer = getPeer(agentKey);
    if (peer) syncTracksToPeer(peer);
    emitChange();
  };

  const setPersistTranscript = (enabled: boolean) => {
    savingTranscript = Boolean(enabled);
    void publishPresence();
    emitChange();
  };

  const sendOnChannel = (ch: DataChannel, data: Uint8Array | string) => {
    if (ch.readyState === 'open') {
      try { ch.send(data); } catch {}
      return;
    }
    if (ch.readyState !== 'connecting') return;
    // Newly created DCEP DataChannels spend a few ms in 'connecting' before SCTP opens them.
    let pending = ch._pendingOutgoing;
    if (!pending) {
      const queued: (Uint8Array | string)[] = [];
      pending = ch._pendingOutgoing = queued;
      const flush = () => {
        if (ch.readyState === 'open') {
          for (const item of queued.splice(0)) { try { ch.send(item); } catch {} }
          return;
        }
        if (ch.readyState === 'connecting' && !lifetime.aborted) setTimeout(flush, 10);
      };
      setTimeout(flush, 10);
    }
    if (pending.length < 32) pending.push(data);
  };

  const dataStream = (label: string, options: PeerDataStreamOptions = {}) => {
    let spec = dataStreamSpecs.get(label);
    if (!spec) {
      spec = { options, listeners: new Set(), channels: new Map() };
      dataStreamSpecs.set(label, spec);
      for (const peer of peersNow()) {
        if (!peer.streams?.available || getPeer(peer.peerId) !== peer) continue;
        try {
          const ch = peer.streams.open!(label, options);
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
    const room = spec;
    return Object.freeze({
      label,
      directPeers: () => [...room.channels.keys()],
      send(data: Uint8Array | string, targetPeerId: string | null = null) {
        if (targetPeerId) {
          const target = room.channels.get(targetPeerId);
          if (target) sendOnChannel(target, data);
          return;
        }
        for (const ch of room.channels.values()) sendOnChannel(ch, data);
      },
      onMessage(listener: DataListener) {
        room.listeners.add(listener);
        return () => { room.listeners.delete(listener); };
      },
      close() {
        for (const ch of room.channels.values()) { try { ch.close(); } catch {} }
        room.channels.clear();
        room.listeners.clear();
        dataStreamSpecs.delete(label);
      },
    });
  };

  function snapshot(): Readonly<MediaRoomSnapshot> {
    const list: RoomParticipant[] = [];
    // The call's other participants (never this device itself), in key order
    for (const info of participants.values()) {
      const peerId = info.peerId;
      const peer = getPeer(peerId);
      const hasMedia = Boolean(peer?.media?.available);
      list.push({
        peerId,
        displayName: labelFor(peerId, { handle: info.handle }),
        kind: info.kind || 'human',
        handle: info.handle,
        mode: info.mode,
        joined: true,
        muted: info.muted,
        cameraOn: info.cameraOn,
        screenSharing: Boolean(info.screenStreamId),
        speaking: info.speaking,
        // `connecting` until a link (or the SFU) carries media; `failed` when a direct link could not be made even with TURN
        transportKind: hasMedia ? (peer?.transportKind === 'sfu' ? 'sfu' : 'direct') : directFailed.has(peerId) ? 'failed' : 'connecting',
        mediaAvailable: hasMedia,
        // Renegotiations of the current link Chronolog gave up on (rolled back and retried).
        negotiationFailures: (() => { const f = negotiationFailures.get(peerId); return f && f.peer === peer ? f.failures : 0; })(),
        stream: remoteMedia.get(peerId)?.stream ?? null,
        audioApproved: info.kind === 'agent' ? (agentAudio === 'allow' || approvedAudioAgents.has(peerId)) : true,
      });
    }
    const humans = list.filter(p => p.kind !== 'agent');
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
      // `sfu` once the call runs through the page host's SFU, `direct` (the mesh) otherwise
      transportKind: sfu ? 'sfu' : 'direct',
      sfuAvailable: sfuAvailable(),
      // Why the SFU stopped (`usage`: the owner's media allowance is used up; `failed`; `e2ee_unsupported`), or null
      sfuStopped,
      e2ee: Object.freeze({
        enabled: Boolean(sfu && sfuE2ee),
        required: e2eeRequired,
        supported: e2eeCaps.supported,
        algorithm: SFU_E2EE_ALGORITHM,
        epoch: sfuE2ee?.epoch() ?? 0,
      }),
      // Why this device sends audio only, when it does (`{ code: 'mesh_full', message }`)
      notice,
      participants: list,
      agents: list.filter(p => p.kind === 'agent'),
      humans,
      // Labelled now, from the current members: durable entries carry only their author's key.
      transcript: mergeUtterances(durableUtterances, liveUtterances).map(u => ({ ...u, displayName: labelFor(u.author, { handle: infoOf(u.author)?.handle }) })),
    });
  }

  const setDurableUtterances = (items: CallUtterance[] | null | undefined) => {
    durableUtterances = Array.isArray(items) ? items : [];
    emitChange();
  };

  const dispose = async () => {
    await leave();
    stop.abort(new Error('MEDIA_ROOM_DISPOSED'));
    clearInterval(rosterTimer);
    offMembers?.();
    offPresence?.();
    offIce?.();
    offDirect?.();
    await leaveSfu(null);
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
    subscribe(listener: (state: Readonly<MediaRoomSnapshot>) => unknown) {
      listeners.add(listener);
      try { listener(snapshot()); } catch {}
      return () => { listeners.delete(listener); };
    },
    dispose,
  });
}
