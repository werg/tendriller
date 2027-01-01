# WebRTC video, audio, custom streams & agent call following

A call is three things on a page log: durable state (notes, saved transcripts), the page presence
and live signals (who is in the call, captions), and media and binary streams that travel between
members' devices over the page's peer links, or through the page's SFU once a call outgrows a mesh.
Start with [Build an app](BUILD_AN_APP.md), [Peer connections](PEER_CONNECTIONS.md),
[Multi-tab](MULTI_TAB.md) and [Session bootstrap](SESSION_BOOTSTRAP.md).

## What travels where

| Layer | Owned by | What travels here | Offline behavior |
| --- | --- | --- | --- |
| **Identity & admission** | The page log's membership (`session.members()`) | Who may join: everyone admitted to the page can join its call; the call template mounts the shared devices view (`helpers/devices-view.ts`) for invites, approvals and removals. Links are made only with current members | A device removed from the page can no longer sign into the call |
| **Durable state** | `session.command` / `session.query` (topic `call`) | Saved meeting notes (`callNoteAdd`), opt-in saved transcript utterances (`callTranscriptAppend`), the `callState` query | Full local read and write offline; syncs when the device reconnects |
| **Who is in the call** | The page presence's `call` section (`session.presence`, read with `callParticipants`) | `{ id, mode: 'av' \| 'audio' \| 'transcript', muted, camera, screen?, speaking, saving, handle?, sfu? }` per participant; leaving removes the section at once, a closed tab goes offline | Gone while offline; Chronolog republishes it on reconnection |
| **Live signals** | `session.signals` (signed, TTL-bounded, never stored) | Live captions (`call/transcript.interim` and `.final`), `call/media.resend` | Dropped while offline |
| **Media & binary streams** | Held peer links (`attachment.rtc.connect`), or the SFU | RTP audio/video tracks (`media.addTrack` / `media.onTrack`) and custom `app:*` data streams (`streams.open` / `streams.onStream`), renegotiated in-band | A participant no link reaches and no SFU serves shows **No direct connection**; captions, notes and chat still reach it |

## Mesh first, the SFU past it

The call room (`createMediaRoom` in `shared/media/call-room.ts`) starts every call as a direct mesh:

- While joined it holds a link to each participant it exchanges media with (`attachment.rtc.connect`,
  dialled with the page's ICE policy: STUN, plus TURN within the owner's plan) and releases it when they
  leave. An agent in `audio` mode gets a link once this person approves its audio. A link that could not be
  made even through TURN is asked for again after `DIRECT_RETRY_MS` (15 s) and shows as `failed`.
- Past `MESH_VIDEO_SENDERS` (6) people sending video, or once a direct link failed, the call moves to the
  SFU (`shared/media/sfu-transport.ts`, Cloudflare Realtime through `/_tendril/peers/sfu/*`) **only if**
  the page's ICE policy says `sfuAvailable` (the deployment has `CF_REALTIME_*` and the owner's plan allows
  it). Each participant then publishes its tracks to the SFU and announces its SFU session in its `call`
  section; the others pull them from there. When the owner's SFU allowance runs out, the call goes back
  to the mesh and the room says so (`sfuStopped: 'usage'`).
- Media through the SFU is always end-to-end encrypted. A browser without encoded transforms is refused
  there: it keeps its direct links and says so (`sfuStopped: 'e2ee_unsupported'`). Each sender's key goes
  to the others in the call in `call/sfu.e2ee.key` signals, and changes when somebody leaves
  (`shared/media/sfu-e2ee.ts`).
- The host meters the SFU itself: every pulled track costs its bitrate ceiling (audio 128 kbps; video
  1.2, 2.5 or 4.5 Mbps for the plan's 480p, 720p or 1080p cap) while it is pulled, prepaid a minute
  ahead, and the SDP answers it returns cap the publisher's encoder at the same rates. The transport
  heartbeats every 15 s (`peers/sfu/heartbeat`); a session that stops heartbeating for 45 s is closed at
  Cloudflare by the page's alarm and charged up to the close. The heartbeat answers
  `continueSfu: false` (with the session already closed) once the owner is out of media; the bytes a
  device reports are diagnostics only. Publishing, and direct mesh media, are never charged. See
  [How media is metered](PRICING.md#how-media-is-metered).
- Without an SFU, a person who joins a call that already has 6 video senders joins with audio only and is
  told why (`snapshot().notice`, `{ code: 'mesh_full' }`); they still see and hear everyone.
- Each sender's camera resolution follows how many devices receive it (`adaptiveVideoConstraints`):
  720p for two, 480p up to four, 360p beyond.

`snapshot()` reports `transportKind` (`direct` or `sfu`), `sfuAvailable`, `sfuStopped`, `notice`, and per
participant `transportKind` (`direct`, `sfu`, `connecting` or `failed`).

### Where each piece runs

| Piece | Browser page | Native agent (`openNativePage`) |
| --- | --- | --- |
| Signed rendezvous and in-band renegotiation | The page's Worker, which holds the session and its key (Chronolog's mesh) | The owner process |
| `RTCPeerConnection`, tracks, `app:*` channels | The tab that opened the Worker (`createWorkerRtcEndpoint` / `tabLogPeers` in `session/browser-rtc.ts`), because a Worker has neither WebRTC nor the tab's camera ([Multi-tab](MULTI_TAB.md)) | The same process, with `werift` (`nativePeerHandles` in `@tendriller/core/log-peers`) |
| What page code reads | `attachment.rtc`: `peers()`, `getPeer`, `onPeer`, `connect`, `release`, `ice`, `onIce`, `iceConfiguration` | `owner.rtc`: the same |

The rendezvous runs over the log's live signals (topic `rtc`): every signalling message is signed with
the sending device's ML-DSA-65 key and bound to the log, both devices and fresh nonces, and the signed SDP
carries the DTLS fingerprints, so the log service can delay a connection but cannot splice itself into
one. Each `LOG_RTC_*` code has a next action in `session/diagnostic-actions.ts`. The transport inspector
and the `tendril agent run` health line report the links ([Transport diagnostics](TRANSPORT_DIAGNOSTICS.md)).

The call agent (`followCall`, `mode: 'audio'`) holds a link to every person in the call the same way;
its audio arrives once the person approves it.

## Quickstart: Video conferencing page with an AI agent

Create a page from the catalog's `call` template in an agent workspace (`page new` also initializes its log and builds and publishes it):

```sh
tendril template install call --from global
tendril page new standup --template call --name "Team Standup"
tendril agent run
```

### Browser page (`page.mjs`)

The template's `page.mjs` opens the page's owner, installs the session's backend, signals and transport,
and mounts `mountCallRoom` from `shared/ui/call-room.ts` (which wraps `createMediaRoom`):

```js
import { openBrowserOwner } from '@tendriller/core/browser-owner';
import { createApplicationBackend } from '@chronolog/peer-session/browser';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { mountCallRoom } from '@tendriller/kit/ui/call-room';

const attachment = await openBrowserOwner({
  workerUrl: new URL('./worker.mjs', import.meta.url),
  profileId: browserProfileId(configuration.applicationId),
  applicationId: configuration.applicationId,
  configuration,
});
const session = attachment.session;
window.tendril.application.install(createApplicationBackend(session));
window.tendril.signals.install(session.signals);
window.tendril.transport.install(session);

const callUi = await mountCallRoom({
  runtime: window.tendril,
  session,
  attachment,
  container: root,
  title: 'Team Standup',
  transcription: 'model',   // continuous on-device speech-to-text ('model' | 'off')
  persistTranscript: false, // opt-in durable transcript saving on the page log
  agentAudio: 'ask',        // 'ask' (explicit consent) | 'allow' | 'deny'
  stage: true,
});
window.tendril.ready();
```

Tabs of one profile share the store and each hosts its own RTC, so a second tab opens the same call without
taking it from the first ([Multi-tab](MULTI_TAB.md)). Call `callUi.dispose()` and `attachment.detach()` on
`pagehide`.

What `mountCallRoom` + `createMediaRoom` provide out of the box:

- **Hair-check lobby** with local camera preview before joining; camera/mic acquisition always requires a trusted user gesture.
- **Responsive desktop & 320px video grid**, mute/unmute, camera toggle, screen share, and active-speaker rings.
- **Continuous on-device per-person captions** via `createStreamTranscriber` (`@tendriller/runtime/voice`): each participant transcribes their own microphone locally (never pausing the AudioWorklet during inference) and publishes signed `call/transcript.*` signals attributed to their exact signing key, so speaker attribution holds through the log service and no raw audio goes to a third party.
- **Speakers named by page members**: captions, tiles, notes and the agent's utterances are labelled with the names people chose as members of the page (`session.members()[].displayName`, via `shared/helpers/member-names.ts`). The call keeps no names of its own: saved utterances and notes carry only their author's key, and the lobby has no name field. A member without a name shows as `Anonymous · <alias>` (the first four hex digits of its key); an agent without one shows as `@handle`.
- **Opt-in durable transcripts & notes**: toggling **Save transcript** commits utterances with `callTranscriptAppend` (`call-domain.ts`), and notes with `callNoteAdd`, displaying a persistent **Saving transcript** pill.
- **Persistent agent disclosure & audio consent**: the header always shows whether each present agent is in **Transcript only** mode or **Listening to audio** (requiring explicit human approval when `agentAudio: 'ask'`).
- **Live hot-swappable stage & URL-addressable facets (`stage: true`)**: while joined, `mountCallRoom` automatically holds full-page reloads (`tendril.publication.hold()`) and mounts `facets.json` (`facets/stage.mjs`, `facets/notes.mjs`) via `tendril.publication.mountFacets(...)`. When an agent edits only `facets/*.mjs` or `facets.json` and runs `deploy`, the runtime diffs the new atomic publication manifest and hot-swaps the stage live inside its Shadow DOM, keeping media, canvases and audio uninterrupted. Anyone opening `?view=notes` or `?view=stage` sees that exact view over the same page state. A facet receives `{ session, signals, rtc, room, runtime, callId }` as its context.

### Native agent following the call (`agent.mjs`)

The template's `agent.mjs` opens the page with `openNativePage` and follows the call with `followCall` from
`shared/media/call-agent.ts`:

```js
import { openNativePage } from '@tendriller/kit/native-page';
import { followCall } from '@tendriller/kit/media/call-agent';

const owner = await openNativePage(context, { definition, imports, topics });

// Default: follow per-person transcripts (no audio bandwidth; who is in the call comes from presence, captions arrive as signals)
const call = followCall(owner.session, {
  handle: 'scribe',
  bio: 'Following per-person call transcript',
  mode: 'transcript', // 'transcript' (default) | 'audio'
  onUtterance(utterance) {
    console.log(`[${utterance.displayName}] ${utterance.text}`);
  },
});

// Optional: per-person Opus/PCM audio, when a human approves and a direct link exists
const listener = followCall(owner.session, {
  handle: 'voice-coach',
  mode: 'audio',
  rtc: owner.rtc,           // the agent's direct links (audio mode needs them)
  onAudioTrack(speaker, audio) {
    // audio.rtp: raw Opus RTP frames from werift
    // audio.pcm({ sampleRate: 16000 }): decoded mono PCM (shared/media/native-audio.ts)
    // audio.utterances({ vad: true }): energy/VAD-segmented speech turns for local STT/LLM
  },
});
```

`followCall` returns `participants()`, `transcript()`, `labelFor(key)`, `postNote(...)`, `reply(...)`,
`openDataStream(peerId, label, options)`, `publishAudio(...)`, `directPeers()`, `done` and `close()`.
Transcript mode needs only signals and durable state. Audio mode needs `rtc` (the owner's direct links):
it receives each approving person's audio through `onAudioTrack`, and `openDataStream` and `publishAudio`
use the same links. `publishAudio` adds its track to every link, including links that come up later.

## Cookbook: Custom streams & tracks over a direct link

You do not need `mountCallRoom` to use media or binary streams. A browser tab gets a peer handle from
`attachment.rtc` (`peers()`, `getPeer(peerId)`, `onPeer(listener)`, `connect(peerId)`); a native page
gets the same from `owner.rtc`. Both handles give the same `streams` and `media` controllers. Code that
calls `connectNativeLogPeer` itself holds a `LogPeerConnection`, whose controllers are
`link.session.streams` and `link.session.media`. A link exists once both members asked for it, so both
sides call `connect(peerId)`.

### Custom `app:*` data streams (telemetry, canvas, files)

Labels must begin with `app:`. A connection carries at most 16 of them (`MAX_APP_STREAMS`).

```js
const off = attachment.rtc.onPeer(({ type, peer }) => {
  if (type !== 'connected') return;
  // Streams the remote peer opens
  peer.streams.onStream(async stream => {
    if (stream.label !== 'app:whiteboard') return;
    for await (const packet of stream.messages(peer.signal)) applyStrokePacket(peer.peerId, packet);
  });
  // An unordered, unreliable low-latency stream
  const stream = peer.streams.open('app:whiteboard', { ordered: false, maxRetransmits: 0 });
  stream.send(encodeStroke({ x: 120, y: 48 }));
});
```

Open the link with `await attachment.rtc.connect(otherMemberKey)` on both sides; it rejects when no
direct connection comes up (the two stay on the log service).

Inside a call, `room.dataStream('app:whiteboard', { ordered: false, maxRetransmits: 0 })` does the same
for every call member with a direct link: `send(data, peerId?)`, `onMessage(listener)`, `directPeers()` and
`close()`. Streams the other side opens are received automatically.

### Add and receive media tracks mid-session

Adding or removing a track triggers an in-band Perfect Negotiation with that peer:

```js
const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
for (const peer of attachment.rtc.peers()) {
  for (const track of stream.getTracks()) peer.media.addTrack(track, stream);
}

attachment.rtc.onPeer(({ type, peer }) => {
  if (type !== 'connected') return;
  peer.media.onTrack(({ track, streams }) => {
    attachRemoteVideoElement(peer.peerId, streams[0] ?? new MediaStream([track]));
  });
});
```

A peer can reconnect over a new link before the old one reports `disconnected`: keep per-peer media state
with the peer handle it belongs to, and only let that handle's `disconnected` retire it
(`shared/media/call-room.ts` does).

An offer the other side never answers leaves the connection in `have-local-offer`. Chronolog's
renegotiation watchdog handles it: after `RENEGOTIATION_STALL_MS` (10 s) without any progress (no
signaling, ICE or connection state change, candidate, incoming signal or completed step) it rolls the stuck
offer back to `stable`, reports `WEBRTC_RENEGOTIATION_STALLED` and calls `peer.media.onNegotiationFailed(listener)`
with `{ reason: 'stalled', signalingState, failures }`; the browser then renegotiates the pending tracks. A
slow negotiation that is still moving is never abandoned. The call room counts the failures per participant
(`negotiationFailures`) and, from the second one on a link, also sends its own tracks again on fresh
transceivers.

Crossing offers (both sides add tracks at once) are ordinary glare: the polite side (the one with the higher
key) rolls its own offer back and takes the other one. In Chromium its receivers for the other side's tracks
can then stay `muted` while RTP arrives (no picture, no sound). The call room watches every received track:
one that has not started 6 s after it arrived makes the receiver send `call/media.resend` to that sender,
which sends its tracks again on fresh transceivers.

### Native Node (`werift`): streams & RTP tracks

```js
import { connectNativeLogPeer, createNativeAudioTrack } from '@chronolog/peer-session/webrtc-native';

// Both sides call it with each other's key; `app` is the device's LogApplicationSession
const link = await connectNativeLogPeer(app, { peer: otherMemberKey });

link.session.streams.onStream(async stream => {
  if (stream.label !== 'app:telemetry') return;
  for await (const packet of stream.messages(link.signal)) handleTelemetry(link.peer, packet);
});

// Receive remote audio/video tracks (werift MediaStreamTrack with onReceiveRtp)
link.session.media.onTrack(({ track }) => {
  if (track.kind === 'audio') track.onReceiveRtp.subscribe(rtpPacket => processOpusFrame(link.peer, rtpPacket));
});

// Publish synthetic or TTS Opus RTP audio back into the room
const outboundAudio = createNativeAudioTrack();
link.session.media.addTrack(outboundAudio.raw);

link.signal.addEventListener('abort', () => { /* the connection ended */ });
```

## Guardrails & limits

- **Connection cap**: each member you call is one connection. A tab hosts at most **16** at a time for its Worker (`MAX_CONNECTIONS`), and one connection carries at most **16** `app:*` streams. The mesh carries up to 6 video senders; past that the call moves to the SFU when the page has one, and otherwise later joiners send audio only.
- **Channel namespace**: Custom stream labels must start with `app:` (e.g. `app:audio-meta`, `app:canvas`, `app:file-transfer`). The connection's reliable lane carries only in-band renegotiation and `live` is for disposable frames; neither is a place for application data.
- **No durable writes for media**: Never write raw video frames, PCM audio, or cursor ticks into page commands. Carry live streams over RTP tracks or `app:*` streams, and commit only reviewed artifacts, notes, or explicitly saved transcript utterances to the page log.
- **Lifecycle cleanup**: Stop local `MediaStreamTrack`s on `pagehide` or leave, and always verify camera/mic/screen capture in a real browser at desktop and 320px phone widths (see [Sensors](SENSORS.md) and [Delivery](AGENT_DELIVERY.md)).
