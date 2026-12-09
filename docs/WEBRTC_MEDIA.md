# WebRTC video, audio, custom streams & agent call following

A call is three things on a page log: durable state (notes, saved transcripts), live signals
(presence, captions) that the page's log service relays, and media and binary streams that travel
directly between two members' devices over a WebRTC connection opened with Chronolog's
`connectLogPeer`. Start with [Build an app](BUILD_AN_APP.md), [Peer connections](PEER_CONNECTIONS.md),
[Multi-tab](MULTI_TAB.md) and [Session bootstrap](SESSION_BOOTSTRAP.md).

## What travels where

| Layer | Owned by | What travels here | Offline behavior |
| --- | --- | --- | --- |
| **Identity & admission** | The page log's membership (`session.members()`) | Who may join: everyone admitted to the page can join its call, and the call template mounts the shared devices view (`helpers/devices-view.mjs`) for invites, approvals and removals. A direct connection is made only with a current member, and a removed member is no longer taken | A device removed from the page can no longer sign into the call |
| **Durable state** | `session.command` / `session.query` (authored-time CRDT, topic `call`) | Saved meeting notes (`callNoteAdd`), opt-in saved transcript utterances (`callTranscriptAppend`), the `callState` query | Full local read and write offline; the page's log service settles it when the device reconnects |
| **Live signals** | `session.signals`, relayed by the page's log service over its `_tendril/log/signals` socket (signed, TTL-bounded, never stored; on a private log the service relays ciphertext) | Live captions (`call/transcript.interim` and `.final`), participant presence (`call/presence`: a heartbeat every 5 s; *Leave call* is announced at once and a silent participant drops out after three missed heartbeats, or 5 s after its direct link closes), `call/media.resend`, consent prompts | Dropped while offline; presence expires by itself |
| **Live media & binary streams** | A direct connection per pair of members: `connectLogPeer` (`@chronolog/peer-session/webrtc`), `connectNativeLogPeer` for Node (`/webrtc-native`) | RTP audio/video tracks (`media.addTrack` / `media.onTrack`) and custom `app:*` data streams (`streams.open` / `streams.onStream`), renegotiated in-band over the connection itself; disposable frames on `live` | Direct, or the opt-in SFU transport below. A participant without a media link shows as **Relay (no video)**; media is never silently routed through the host |

## Direct links: `connectLogPeer`

`connectLogPeer(app, { peer })` opens a WebRTC connection from this device to another member of the
page. Both devices call it with each other's public key; the lower key offers. It resolves with
`{ peer, session, live, signal, close() }` once DTLS and SCTP are up (`timeoutMs`, default 30 s, bounds
the rendezvous and the negotiation together). `session.streams` opens `app:*` data channels,
`session.media` adds and receives tracks, and `live` sends disposable frames. `connectNativeLogPeer`
does the same on Node with the bundled `werift` (`native` passes the adapter's options).

The rendezvous runs over the log's live signals (topic `rtc`, `LOG_RTC_SIGNAL_TOPIC`), so a call needs
no separate signalling service and no call token:

- a hello exchange fixes both sides' fresh nonces for this attempt;
- every signalling message is signed with the sending device's ML-DSA-65 key and bound to the log, both
  devices, both nonces and its sequence number, and is taken only from a current member of the page;
- the signed SDP carries the DTLS fingerprints the connection authenticates against, so the log service
  (which only relays) can stop or delay a connection, but cannot splice itself into one or replay an old
  one;
- later negotiations (adding a track, an ICE restart) go over the connection's own reliable lane, which
  carries nothing else, so they are authenticated by DTLS and cost the service nothing.

Diagnostics: `LOG_RTC_SELF` (the key is this device's own) and `LOG_RTC_NOT_A_MEMBER` (the peer is not a
current member) are raised at once; `LOG_RTC_CLOSED` means the session closed before the peer answered,
and a connection that does not come up within `timeoutMs` fails with the WebRTC transport's own timeout.
Each of the `LOG_RTC_*` codes has a next action in `session/diagnostic-actions.mjs`. Replication stays with the log service: peers exchange application data
and media directly and never relay each other's facts ([Peer connections](PEER_CONNECTIONS.md)).

### Where each piece runs

A direct link needs the device's signing key (for the signed rendezvous) and an `RTCPeerConnection`
(for the media). A browser keeps them apart, and a native agent holds both in one process:

| Piece | Browser page | Native agent (`openNativePage`) |
| --- | --- | --- |
| Signed rendezvous (`logPeerSignaling`) and in-band renegotiation | The page's Worker, which holds the session and its key: `connectWorkerLogPeer(app, endpoint, { peer })` (`@chronolog/peer-session/webrtc`) | The owner process: `connectNativeLogPeer` |
| `RTCPeerConnection`, tracks, `app:*` channels | The tab that opened the Worker (`serveWorkerWebRtcConnections`, started by `startTabRtcHost` in `session/browser-rtc.mjs`), because a Worker has neither WebRTC nor the tab's camera ([Multi-tab](MULTI_TAB.md)) | The same process, with `werift` |
| Who to connect to, links' state | The Worker: `createLogPeerLinks` (`@tendriller/core/log-peers`), served to the tab as the owner methods `rtc.connect` and `rtc.links` and the `rtc` push topic | `owner.rtc`: `openNativeLogPeers(app)` (`@tendriller/core/log-peers/native`, which loads Werift on the first link) |
| What page code reads | `attachment.rtc`: `peers()`, `getPeer(peerId)`, `onPeer(listener)` and `connect(peerId)` | `owner.rtc`: the same, plus `links()` and `onLinks(listener)` |

The Worker of the tutorial's page (`shared/helpers/page-worker.mjs`) builds the links from the
`connectLogPeer` its services pass to `openSession` and serves them with `logPeerExtensions`.
`createLogPeerLinks` keeps one link per member: a second `connect` while one is coming up waits for it, a
member removed from the page loses its link, and a failed attempt is listed as a relay with `reason`
`direct_timeout` or `direct_failed`. A link that drops leaves `peers()` at once; nothing reconnects it by
itself.

Nothing connects on its own. Each side asks for the link it wants, and the connection comes up once both
have asked (the rendezvous waits up to 30 s for the other side). That keeps a device's network addresses
from members it is not in a call with:

- **The call room** (`createMediaRoom`) asks, while joined, for a link to every participant in the call whose
  presence says it can open one (`direct: true`): the people in the call, and an agent in `audio` mode once
  this person approved its audio. It asks again after `DIRECT_RETRY_MS` (15 s) while there is no link.
- **The call agent** (`followCall`, `mode: 'audio'`) asks for a link to every person in the call who can
  open one, with the same retry. Its link comes up once the person approves its audio and the person's room
  asks back.

A participant without a link stays on the page's log service: presence, captions, notes and saved
transcripts work, and the room shows it as **Relay (no video)**. The page's transport inspector and the
`tendril agent run` health line report the links ([Transport diagnostics](TRANSPORT_DIAGNOSTICS.md)).

## Quickstart: Video conferencing page with an AI agent

Scaffold the maintained `call` template in an agent workspace:

```sh
npm run page:new -- standup --template call --name "Team Standup"
npm run init -- standup
npm run deploy -- standup
npm run agent
```

### Browser page (`page.mjs`)

The template's `page.mjs` opens the page's owner, installs the session's backend, signals and transport,
and mounts `mountCallRoom` from `shared/ui/call-room.mjs` (which wraps `createMediaRoom`):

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
  peers: window.tendril.host.peers,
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
- **Speakers named by page members**: captions, tiles, notes and the agent's utterances are labelled with the names people chose as members of the page (`session.members()[].displayName`, via `shared/helpers/member-names.mjs`). The call keeps no names of its own: saved utterances and notes carry only their author's key, and the lobby has no name field. A member without a name shows as `Anonymous · <alias>` (the first four hex digits of its key); an agent without one shows as `@handle`.
- **Opt-in durable transcripts & notes**: toggling **Save transcript** commits utterances with `callTranscriptAppend` (`call-domain.mjs`), and notes with `callNoteAdd`, displaying a persistent **Saving transcript** pill.
- **Persistent agent disclosure & audio consent**: the header always shows whether each present agent is in **Transcript only** mode or **Listening to audio** (requiring explicit human approval when `agentAudio: 'ask'`).
- **Live hot-swappable stage & URL-addressable facets (`stage: true`)**: while joined, `mountCallRoom` automatically holds full-page reloads (`tendril.publication.hold()`) and mounts `facets.json` (`facets/stage.mjs`, `facets/notes.mjs`) via `tendril.publication.mountFacets(...)`. When an agent edits only `facets/*.mjs` or `facets.json` and runs `deploy`, the runtime diffs the new atomic publication manifest and hot-swaps the stage live inside its Shadow DOM, keeping media, canvases and audio uninterrupted. Anyone opening `?view=notes` or `?view=stage` sees that exact view over the same page state. A facet receives `{ session, signals, rtc, room, runtime, callId }` as its context.

### Native agent following the call (`agent.mjs`)

The template's `agent.mjs` opens the page with `openNativePage` and follows the call with `followCall` from
`shared/media/call-agent.mjs`:

```js
import { openNativePage } from '@tendriller/kit/native-page';
import { followCall } from '@tendriller/kit/media/call-agent';

const owner = await openNativePage(context, { definition, imports, topics });

// Default: follow per-person transcripts (no audio bandwidth; presence and captions arrive as signals)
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
    // audio.pcm({ sampleRate: 16000 }): decoded mono PCM (shared/media/native-audio.mjs)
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
(`shared/media/call-room.mjs` does).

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

## Hybrid media transport (Cloudflare Realtime SFU/TURN)

`createMediaRoom({ transport })` accepts any `MediaTransport`. On Pro, Team or self-hosted deployments with
Cloudflare Realtime credentials configured, `createHybridMediaTransport` (`shared/media/sfu-transport.mjs`)
queries the host's `peers/ice` route for short-lived TURN credentials and promotes a room from direct mesh
to Cloudflare Realtime SFU (`peers/sfu/*`) when strict NAT blocks direct media or video participants exceed
4, degrading back to audio-only or direct media if a monthly media budget is exhausted. Captions, notes and
saved transcripts never depend on the media transport.

## Guardrails & limits

- **Connection cap**: each member you call is one connection. A tab hosts at most **16** at a time for its Worker (`MAX_CONNECTIONS`), and one connection carries at most **16** `app:*` streams. Full-mesh A/V video works comfortably for small-group calls; larger rooms can disable video, use the SFU transport, or keep text and transcript sync active over the page log.
- **Channel namespace**: Custom stream labels must start with `app:` (e.g. `app:audio-meta`, `app:canvas`, `app:file-transfer`). The connection's reliable lane carries only in-band renegotiation and `live` is for disposable frames; neither is a place for application data.
- **No durable writes for media**: Never write raw video frames, PCM audio, or cursor ticks into page commands. Carry live streams over RTP tracks or `app:*` streams, and commit only reviewed artifacts, notes, or explicitly saved transcript utterances to the page log.
- **Lifecycle cleanup**: Stop local `MediaStreamTrack`s on `pagehide` or leave, and always verify camera/mic/screen capture in a real browser at desktop and 320px phone widths (see [Sensors](SENSORS.md) and [Delivery](AGENT_DELIVERY.md)).
