// The call room's SFU transport: Cloudflare Realtime, through the page host's SFU control plane
// (`_tendril/peers/sfu/*`, available only where the deployment has CF_REALTIME_* credentials and
// the owner's plan includes group video; `peers/ice` says so as `sfuAvailable`).
//
// A call starts as a direct mesh over the page's peer links (media/call-room.ts). The room moves
// to this transport past MESH_VIDEO_SENDERS video senders, or when a direct link failed even with
// TURN, if the SFU is available. Then each participant holds one RTCPeerConnection to the SFU
// (configured by the page's ICE policy), publishes its tracks once, and pulls the tracks the
// others published. Who published what travels in the page's presence: the `call` section's
// `sfu: { session, tracks }` (helpers/presence.ts `callParticipants`), never a separate signal.
//
// The transport presents the same per-peer handles as the direct mesh (`media.addTrack`,
// `media.onTrack`), so the room's track logic does not change; adding a track for several peers
// publishes it once.
//
// The host meters the SFU itself (each pulled track at its bitrate ceiling, prepaid a minute
// ahead) and keeps a session only while it heartbeats (`peers/sfu/heartbeat`). The heartbeat's
// `continueSfu: false` is the host's decision that the owner's media allowance ran out: the
// session is already closed and the room goes back to the mesh. The bytes this device reports
// are diagnostics; they never change what the owner is charged.
import type { CallParticipant } from '../helpers/presence.ts';
import type { SfuE2eeHooks } from './sfu-e2ee.ts';

export const SFU_HEARTBEAT_MS = 15_000;
const TRACK_NAME_MAX = 120;

/** What the SFU control plane answers, as far as it is read. */
export interface SfuAnswer {
  sessionId?: string;
  sessionDescription?: RTCSessionDescriptionInit;
  tracks?: { mid?: string; trackName?: string }[];
  requiresImmediateRenegotiation?: boolean;
  continueSfu?: boolean;
  error?: { message?: string; code?: string };
}

export type SfuApi = (path: string, request?: { method?: string; body?: unknown }) => Promise<SfuAnswer>;

export interface SfuSender {
  track: MediaStreamTrack;
}

export type SfuTrackListener = (event: { track: MediaStreamTrack; streams: readonly MediaStream[] }) => void;

/** One participant on the SFU, shaped like a mesh peer handle without data streams. */
export interface SfuPeerHandle {
  peerId: string;
  transportKind: 'sfu';
  media: {
    readonly available: boolean;
    addTrack(track: MediaStreamTrack): SfuSender;
    removeTrack(sender: SfuSender): void;
    onTrack(listener: SfuTrackListener): () => boolean;
  };
  streams: { readonly available: false };
}

export type SfuPeerListener = (event: { type: 'connected' | 'disconnected'; peer: SfuPeerHandle }) => void;

interface SfuRemote {
  handle: SfuPeerHandle;
  session: string | null;
  pulled: Map<string, string>;
  listeners: Set<SfuTrackListener>;
}

export interface SfuAnnouncement {
  session: string;
  tracks: string[];
}

export interface SfuTransportOptions {
  api: SfuApi;
  iceConfiguration: () => RTCConfiguration | Promise<RTCConfiguration>;
  callId?: string;
  selfKey: string;
  /** The host's answer or error. */
  onUsageLimit?: (cause: unknown) => unknown;
  onSessionLost?: (error: unknown) => unknown;
  onAnnounce?: (announcement: SfuAnnouncement | null) => unknown;
  createPeerConnection?: (configuration: RTCConfiguration) => RTCPeerConnection;
  heartbeatEveryMs?: number;
  /** Optional E2EE media transform hooks (SFrame-style AES-256-GCM over Encoded Streams). */
  e2ee?: SfuE2eeHooks | null;
}

export type SfuTransport = ReturnType<typeof createSfuTransport>;

/** `api(path, { method, body })` for the page host's SFU control plane, over `fetch`. */
export function pageSfuApi(
  base = globalThis.window?.tendril?.identity?.base ?? './',
  doFetch: typeof fetch = globalThis.fetch.bind(globalThis),
): SfuApi {
  return async (path: string, { method = 'POST', body }: { method?: string; body?: unknown } = {}) => {
    const res = await doFetch(new URL(`_tendril/peers/sfu/${path}`, new URL(base, globalThis.location?.href ?? 'http://localhost/')).href, {
      method, credentials: 'same-origin',
      ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    const data = (await res.json().catch(() => ({}))) as SfuAnswer;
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
 * the mesh); `onSessionLost(error)` when the host closed this session (its heartbeats went quiet). `createPeerConnection` defaults to the browser's.
 */
export function createSfuTransport({
  api, iceConfiguration, callId = 'main', selfKey,
  onUsageLimit, onSessionLost, onAnnounce,
  createPeerConnection = configuration => new globalThis.RTCPeerConnection(configuration),
  heartbeatEveryMs = SFU_HEARTBEAT_MS,
  e2ee = null,
}: SfuTransportOptions) {
  if (typeof api !== 'function' || typeof iceConfiguration !== 'function' || typeof selfKey !== 'string') throw TypeError('createSfuTransport needs api, iceConfiguration and selfKey');
  let pc: RTCPeerConnection | null = null;
  let sessionId: string | null = null;
  let opening: Promise<string | null> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let disposed = false, lastBytes = 0;
  let queue: Promise<unknown> = Promise.resolve();
  const serial = (fn: () => Promise<void>) => { const next = queue.then(fn, fn); queue = next.then(() => {}, () => {}); return next; };
  const published = new Map<MediaStreamTrack, { name: string; transceiver: RTCRtpTransceiver }>();
  /** The room's senders, one per participant a track is sent to. */
  const senders = new Map<MediaStreamTrack, Set<SfuSender>>();
  /** by peer id; `pulled` is track name to mid */
  const remotes = new Map<string, SfuRemote>();
  /** mid to peer id */
  const byMid = new Map<string, string>();
  const peerListeners = new Set<SfuPeerListener>();
  const announcement = (): SfuAnnouncement | null => sessionId ? { session: sessionId, tracks: [...published.values()].map(item => item.name) } : null;
  const announce = () => { try { onAnnounce?.(announcement()); } catch { /* The room's */ } };

  const open = () => opening ??= (async () => {
    const configuration = await iceConfiguration();
    const rtcConfig: RTCConfiguration & { encodedInsertableStreams?: boolean } = {
      ...configuration,
      bundlePolicy: 'max-bundle',
      ...(e2ee?.useLegacyEncodedStreams ? { encodedInsertableStreams: true } : {}),
    };
    pc = createPeerConnection(rtcConfig);
    pc.addEventListener('track', event => {
      const peerId = event.transceiver?.mid ? byMid.get(event.transceiver.mid) : undefined;
      const remote = peerId && remotes.get(peerId);
      if (!remote) return;
      if (e2ee && event.receiver && (event.track.kind === 'audio' || event.track.kind === 'video')) {
        e2ee.attachReceiver(event.receiver, peerId, event.track.kind);
      }
      for (const listener of remote.listeners) { try { listener({ track: event.track, streams: event.streams }); } catch { /* A listener's */ } }
    });
    const created = await api('sessions', { body: { callId, peerId: selfKey } });
    if (disposed) throw Error('SFU_TRANSPORT_CLOSED');
    sessionId = created.sessionId ?? null;
    heartbeatTimer = setInterval(() => { void heartbeat(); }, heartbeatEveryMs);
    heartbeatTimer.unref?.();
    return sessionId;
  })();

  const publish = (track: MediaStreamTrack) => serial(async () => {
    if (disposed || published.has(track) || !senders.has(track)) return;
    await open();
    const link = pc!;
    const transceiver = link.addTransceiver(track, { direction: 'sendonly' });
    if (e2ee && track.kind === 'video' && typeof transceiver.setCodecPreferences === 'function') {
      try {
        const caps = typeof RTCRtpSender !== 'undefined' ? RTCRtpSender.getCapabilities?.('video')?.codecs ?? [] : [];
        if (caps.length > 0) {
          const rank = (mime: string) => {
            const m = mime.toLowerCase();
            if (m === 'video/vp8') return 0;
            if (m === 'video/vp9') return 1;
            if (m === 'video/av1') return 2;
            if (m === 'video/h264') return 4;
            return 3;
          };
          transceiver.setCodecPreferences([...caps].sort((a, b) => rank(a.mimeType) - rank(b.mimeType)));
        }
      } catch { /* browser rejected codec preference hint */ }
    }
    if (e2ee && transceiver.sender && (track.kind === 'audio' || track.kind === 'video')) {
      e2ee.attachSender(transceiver.sender, track.kind);
    }
    const name = `${callId}.${selfKey.slice(0, 16)}.${track.kind}.${String(track.id).slice(0, 12)}`.slice(0, TRACK_NAME_MAX);
    published.set(track, { name, transceiver });
    const offer = await link.createOffer();
    await link.setLocalDescription(offer);
    const answer = await api('tracks', {
      body: {
        sessionId, sessionDescription: { type: offer.type, sdp: offer.sdp },
        tracks: [{ location: 'local', mid: transceiver.mid, trackName: name }],
      },
    });
    if (answer?.sessionDescription) await link.setRemoteDescription(answer.sessionDescription);
    announce();
  });

  const unpublish = (track: MediaStreamTrack) => serial(async () => {
    const item = published.get(track);
    const link = pc;
    if (!item || !link) return;
    published.delete(track);
    try { item.transceiver.direction = 'inactive'; } catch { /* Already stopped */ }
    const offer = await link.createOffer();
    await link.setLocalDescription(offer);
    const answer = await api('close', {
      method: 'PUT',
      body: {
        sessionId, endSession: false, tracks: [{ mid: item.transceiver.mid }],
        sessionDescription: { type: offer.type, sdp: offer.sdp },
      },
    }).catch(() => null);
    if (answer?.sessionDescription) await link.setRemoteDescription(answer.sessionDescription);
    announce();
  });

  const pull = (peerId: string, wanted: { readonly session: string; readonly tracks: readonly string[] }) => serial(async () => {
    const remote = remotes.get(peerId);
    if (disposed || !remote) return;
    const fresh = wanted.tracks.filter(name => !remote.pulled.has(name));
    if (!fresh.length) return;
    await open();
    const answer = await api('tracks', { body: { sessionId, tracks: fresh.map(trackName => ({ location: 'remote', sessionId: wanted.session, trackName })) } });
    for (const track of answer?.tracks ?? []) if (track.mid && track.trackName) { remote.pulled.set(track.trackName, track.mid); byMid.set(track.mid, peerId); }
    if (answer?.requiresImmediateRenegotiation && answer.sessionDescription) {
      const link = pc!;
      await link.setRemoteDescription(answer.sessionDescription);
      const local = await link.createAnswer();
      await link.setLocalDescription(local);
      await api('renegotiate', { method: 'PUT', body: { sessionId, sessionDescription: { type: local.type, sdp: local.sdp } } });
    }
  });

  // Every interval, whatever was received: without heartbeats the host closes the session.
  async function heartbeat() {
    if (disposed || !pc || !sessionId) return;
    let receivedBytes = 0;
    try {
      if (typeof pc.getStats === 'function') {
        let bytes = 0;
        for (const report of (await pc.getStats()).values()) {
          if (report.type === 'inbound-rtp' && typeof report.bytesReceived === 'number') bytes += report.bytesReceived;
        }
        receivedBytes = Math.max(0, bytes - lastBytes);
        lastBytes = Math.max(lastBytes, bytes);
      }
    } catch { /* Diagnostics only */ }
    try {
      const answer = await api('heartbeat', { body: { sessionId, receivedBytes } });
      if (answer?.continueSfu === false) onUsageLimit?.(answer);
    } catch (cause) {
      const status = typeof cause === 'object' && cause !== null && 'status' in cause ? (cause as { status?: number }).status : undefined;
      if (status === 429 || status === 402) onUsageLimit?.(cause);
      // 403: the host no longer holds the session (it closed one that went quiet).
      else if (status === 403) onSessionLost?.(cause);
    }
  }

  const handleFor = (peerId: string): SfuPeerHandle => {
    let remote = remotes.get(peerId);
    if (remote) return remote.handle;
    const created: SfuRemote = { handle: null as unknown as SfuPeerHandle, session: null, pulled: new Map(), listeners: new Set() };
    created.handle = Object.freeze({
      peerId,
      transportKind: 'sfu' as const,
      media: Object.freeze({
        available: true,
        addTrack(track: MediaStreamTrack): SfuSender {
          const sender = { track };
          if (!senders.has(track)) senders.set(track, new Set());
          senders.get(track)?.add(sender);
          void publish(track).catch(() => {});
          return sender;
        },
        removeTrack(sender: SfuSender) {
          const set = senders.get(sender?.track);
          if (!set?.delete(sender)) return;
          // Published once for everyone: withdrawn when no participant is sent it any more
          if (!set.size) { senders.delete(sender.track); void unpublish(sender.track).catch(() => {}); }
        },
        onTrack(listener: SfuTrackListener) { created.listeners.add(listener); return () => created.listeners.delete(listener); },
      }),
      streams: Object.freeze({ available: false as const }),
    });
    remote = created;
    remotes.set(peerId, remote);
    return remote.handle;
  };

  return Object.freeze({
    kind: 'sfu' as const,
    peers: () => [...remotes.values()].filter(remote => remote.session).map(remote => remote.handle),
    getPeer: (peerId: string) => remotes.get(peerId)?.session ? remotes.get(peerId)?.handle : undefined,
    onPeer(listener: SfuPeerListener) { peerListeners.add(listener); return () => peerListeners.delete(listener); },
    /** This device's SFU session and published track names, for its presence (`call.sfu`). */
    announcement,
    /** Open the SFU session (before any track is published, so the presence can name it). */
    start: () => open().then(() => announce()),
    /**
     * Follow the call's participants on the SFU (`callParticipants(...)` entries with `sfu`):
     * a new one gets a handle (`connected`) and its tracks are pulled; one that left is dropped.
     */
    follow(participants: readonly Readonly<CallParticipant>[]) {
      const present = new Set<string>();
      for (const info of participants) {
        if (!info.sfu || info.peerId === selfKey) continue;
        present.add(info.peerId);
        const handle = handleFor(info.peerId), remote = remotes.get(info.peerId)!;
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
      clearInterval(heartbeatTimer);
      if (sessionId) await api('close', { method: 'PUT', body: { sessionId, endSession: true, tracks: [] } }).catch(() => {});
      try { pc?.close(); } catch { /* Closed */ }
      for (const remote of remotes.values()) for (const listener of peerListeners) { try { listener({ type: 'disconnected', peer: remote.handle }); } catch { /* A listener's */ } }
      remotes.clear(); published.clear(); senders.clear(); peerListeners.clear();
      sessionId = null; pc = null;
    },
  });
}
