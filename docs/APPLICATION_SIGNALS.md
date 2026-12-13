# Live application signals

Signals carry ephemeral observations through the application session. They have no durable
operation identity or replay cursor. Use them for presence, cursor position, previews, progress
and device observations that are useful only while fresh.

On a page log, signals travel through the page's log service: a device signs each frame and sends
it to the service, which relays it over the `_tendril/log/signals` WebSocket to the other members
listening on the page. On a private log the frame is sealed under the page's key group, so the
service relays ciphertext. The service keeps recent signals in memory for at most two minutes and
never stores them. `session.signals.delivery` is `'relay'`. Signals do not travel over direct
links today; the target, where they travel over links among the members subscribed to a topic, is
in `docs/design/PEER_TO_PEER.md`.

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

A received signal is `{ topic, payload, authorId, sentAtMs }`. `authorId` is the sending device's
key, checked from the signed frame; a payload cannot claim another sender's identity. A
subscription yields signals from other devices, in the order the service relayed them, until its
`signal` aborts or the session closes; a device does not receive its own sends. Pass `to` (a device
key) to address one member; the others never receive it. A topic is not a read grant: every member
listening on the page can see its signals.

A subscription is not a current-value query, a replay cursor or a cache of earlier sends. A
late-joining agent should request a fresh observation or status announcement through the same
session. If a resident receiver retains the last value for short-lived agent tools, bound that
cache and expire entries even when no later packet arrives. Report stale or disconnected state
separately from the previous value. To keep simultaneous runs apart, put the run identity in the
payload and filter by `authorId` and that identity.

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
| Media and large live streams | A direct link (`connectLogPeer`, [WebRTC media](WEBRTC_MEDIA.md)) |

The service refuses a payload larger than 64 KiB (`SIGNAL_TOO_LARGE`). Browser objects such as
`Blob`, `MediaStream` and sensor event objects are not signal JSON. Extract the needed fields; use
content for media bytes.

Document each payload's units, capture time and any accuracy or quality fields. A newly sent
signal can still contain an old measurement. Enforce the application's maximum sample age as well
as signal expiry, with explicit clock assumptions across devices.

Rate-limit and coalesce replaceable samples at the source **before** sending. Await each send, and
discard or replace unsent samples according to the application's freshness policy. When a
subscription ends, show that state and obtain fresh observations on reconnection. Do not build a
durable retry queue of old sensor readings.

## Requests and replies

A resolved `send` means the service took the signal, not that a particular member received it.
For on-demand answers use the starter's `shared/helpers/signal-request.mjs`: it waits until
`session.status.connectedPeers` reports the log service reachable, re-sends the same request ID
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

The [agent request helpers](AGENT_REQUESTS.md) use ephemeral signals for live availability. Bind
the publisher to the actual request worker's lifetime and implemented topics. A long-running native
page owner or event forwarder may remain connected after that worker exits; it must not keep
advertising the assistant as available. Filter by authenticated peer, `consumerId` and request
topic when workers share a signing identity. Graceful shutdown reports stopped; abrupt failure ages
to stale. Requests, receipts and final answers remain durable, and no presence signal establishes
future conversation wake.
