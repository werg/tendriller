# Live application signals

Signals carry ephemeral observations through the application session. They have no durable
operation identity or replay cursor. Use them for cursor position, drafts, previews, progress and
device observations that are useful only while fresh. Who is on the page is the page's presence
(below), not a signal topic.

## Topics are groups

A device joins a topic's group by subscribing to it or with `session.signals.join(topic)` (which
resolves to its leave); the page's presence lists the topics each device joined. A frame of a topic
goes only to the devices that joined it: over the peer links among them, and through the page's
log service (the `_tendril/log/signals` WebSocket) to a member no link reaches. Chronolog's mesh
links a group's members directly, so a group's traffic stays among them
([Peer connections](PEER_CONNECTIONS.md)). Every frame is signed by its device and, on a private
log, sealed under the page's key group, whatever path it takes; the service relays ciphertext and
keeps nothing. A received signal says how it came (`via: 'peer' | 'relay'`).

Frames over a link ride its unreliable, unordered live lane: a signal can be lost or arrive out of
order. Send state (the latest draft, the latest cursor), not a step a receiver must not miss.

Install the session's signal port with `tendril.signals.install(session.signals)`, or pass
`signals` when calling `startRuntime`. The binding can be installed independently from the durable
application binding. An uninstalled port rejects immediately and queues nothing for later replay.

On the receiving participant, start observing before the producer sends:

```js
const abort = new AbortController();
for await (const signal of tendril.signals.subscribe({ topics: ['typing'], signal: abort.signal })) {
  renderTyping(signal.authorId, signal.payload);
}
```

On the sending page, after installing its own session's signal port:

```js
await tendril.signals.send('typing', { active: true }, { ttlMs: 1000 });
```

A received signal is `{ topic, payload, authorId, session, sentAtMs, via }`. `authorId` is the sending
device's key and `session` the sending session of it (a tab or process), checked from the signed frame; a payload cannot claim another sender's identity. A
subscription yields signals from other devices until its `signal` aborts or the session closes; a
device does not receive its own sends, and tabs of one browser profile are one device. Pass `to` (a
device key) to address one member (each of its sessions receives it); the others never receive it. Topics under `chronolog:` and the
topic `rtc` are the fabric's own (`SIGNAL_TOPIC_RESERVED`). A topic is not a read grant: every
member of the page can join it.

A subscription is not a current-value query, a replay cursor or a cache of earlier sends. A
late-joining agent should request a fresh observation through the same session. To keep
simultaneous runs apart, put the run identity in the payload and filter by `authorId` and that
identity.

## Shared windows: one group per open window

The desktop puts each shared window it shows in its own group (`joinWindowGroup` in
`@tendriller/kit/helpers/window-group`, topic `window/<id>`): showing the window joins, hiding or
closing it leaves. Its live input drafts, canvas cursors and previews go to that group alone, so
they reach exactly the devices that have the window open, and its titlebar shows them
(`presenceViewers`). The desktop's real-time simulations (Freedoom co-op, Game of Life) send each
seat's inputs to the window's group with the kit's `simulation-runtime`: every frame repeats the
inputs no peer has acknowledged yet, so a lost frame costs nothing, and a replica that lacks an
input predicts it and rolls back when it arrives. The same inputs are committed to the log, which
seals them; nobody leads and nobody waits. `createOrderedLane` remains for protocols that need
every packet in order.

## The page presence

`session.presence` (`@tendriller/core/presence`, over Chronolog's `app.presence`) is the page's one
answer to "who is here". Each device publishes one state of at most 1 KiB, in sections:

| Section | Set by | Read with (`@tendriller/kit/helpers/presence`) |
| --- | --- | --- |
| `who` `{ label, kind }` | the page (desktop, commons), agents | `presencePeople` |
| `activity` `{ phase, path?, summary? }` | the desktop, Studio tools | `presencePeople` |
| `call` `{ id, mode, muted, camera, screen?, speaking, saving, handle?, sfu? }` | the call room, `followCall` | `callParticipants` |
| `agent` (an agent card with its workers) | `announceAgentPresence` | `presenceAgents`, `watchAgentsPresence` |

`set(section, value)` replaces this device's section (null removes it) and publishes the merged
state; sections set in one turn go out as one signed frame. A state over 1 KiB is refused
(`PRESENCE_STATE_TOO_LARGE`; check first with `fits`). `entries()` and `online()` list the other
devices with the topics they joined; `onChange(listener)` hears every change. Chronolog republishes
the state before it lapses and marks the device offline when its session closes, so a page sends
no heartbeat. Presence is disposable: it says who is online now, never who may do what (that is the
page's admission).

## Page observations and sensor readings

Page code acquires observations with standard browser APIs or an application controller, then
sends them through its existing session. Sensor acquisition and local user controls remain separate
from transport; the signal port does not request browser permission or start a device. See
[sensor tracking and voice](BROWSER_API.md#sensors-and-voice) and the supplied
[media controllers](AI_INPUT.md).

| Observation | Session path |
| --- | --- |
| Small replaceable readings, location previews or derived detections | JSON signals with an expiry |
| Bounded image, audio or other binary evidence | `session.content`; send the resulting small reference when needed |
| Measurements or reviewed evidence that the application intends to retain | A declared command and its emitted events |
| Media and large live streams | A held peer link (`attachment.rtc.connect`, [WebRTC media](WEBRTC_MEDIA.md)) |

A payload larger than 64 KiB is refused (`SIGNAL_TOO_LARGE`). Browser objects such as `Blob`,
`MediaStream` and sensor event objects are not signal JSON. Extract the needed fields; use content
for media bytes.

Document each payload's units, capture time and any accuracy or quality fields. A newly sent
signal can still contain an old measurement. Enforce the application's maximum sample age as well
as signal expiry, with explicit clock assumptions across devices.

Rate-limit and coalesce replaceable samples at the source **before** sending. Await each send, and
discard or replace unsent samples according to the application's freshness policy. When a
subscription ends, show that state and obtain fresh observations on reconnection. Do not build a
durable retry queue of old sensor readings.

## Requests and replies

A resolved `send` means the frame left this device, not that a particular member received it.
For on-demand answers use the starter's `shared/helpers/signal-request.mjs`: it waits until
`session.status.online` reports the log service reachable or `session.status.connectedPeers` reports a direct link, re-sends the same request ID
until the complete reply arrives, and splits and reassembles replies larger than one signal. While
new pieces arrive, retries wait. The authenticated reply from the named member is what proves the
answerer.

The helper has explicit limits; it does not support replies of arbitrary size or infinite answers:

| Boundary | Limit |
| --- | --- |
| One request or reply piece | 16 KiB of JSON, including the helper envelope |
| One serialized reply | 4 MiB of UTF-8 JSON and at most 512 parts; both limits apply |
| Outstanding requests per browser helper | 16 |
| Native reply cache | 32 entries |
| Actually unsettled native handlers, including timed-out handlers | 32 |
| Cached encoded reply payloads | 8 MiB, with space reserved for bounded error replies |

Oversized answers return `REQUEST_REPLY_TOO_LARGE` before sending answer pieces. Use the session's
content facilities or bounded application queries for larger data. The default caller deadline is
30 seconds. Closing the helper or aborting its session cancels connectivity waits, pending requests
and send work. Observe the promise returned by `serveSignalRequests`: terminal delivery failures
reject it.

Cache entries are scoped to authenticated request author and ID. A repeat uses the original
question/input while that entry is retained, and concurrent repeats share one active send. Entries
expire after 60 seconds by default and may be evicted earlier to keep the cache bounded. Recomputed
answers carry a new generation; the browser never combines pieces from different computations.
Every fragment is bound to the authenticated requesting device. This is disposable deduplication,
not durable operation idempotency. Handlers must cooperate with their abort signal.

A live preview and its durable completion are separate operations. For example, drag previews may
be replaced or lost; the final location is submitted as an ordinary application command with an
operation ID. Stopping or disconnecting a signal source must not enqueue its expired previews into
durable history.

## Worker presence when transport and handling are separate

The [agent request helpers](AGENT_REQUESTS.md) publish each request worker in the page presence's
`agent` section. Bind the publisher to the actual request worker's lifetime and implemented topics:
a long-running native page owner may remain connected after that worker exits, and must not keep
advertising it as available. Graceful shutdown marks the worker stopped; a device whose session
ends goes offline and then lapses. Requests, receipts and final answers remain durable, and no
presence establishes future conversation wake.
