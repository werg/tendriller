# Inspect direct connections

Page data always syncs through the page's log service ([Peer connections](PEER_CONNECTIONS.md)).
Next to it, a device can hold direct WebRTC links to other members of the page, which carry a
call's audio and video and custom `app:*` streams ([WebRTC media](WEBRTC_MEDIA.md)). This report
lists those links.

Open **Page options → Application connections** to see them. The panel leads with a plain-language
summary (announced politely to screen readers), for example *Connected directly to 1 device. Your
changes sync through the page's service.*, *Connecting directly…* or *No direct connections.* Each
link then shows:

- **who**, resolved locally in this page and never shown as a key:
  - an agent by its public `@handle` (from the page's agent roster, or the
    host-attested `@handle` label of its signed admission);
  - **Your other device** for another device admitted under the viewer's own
    account, with a short label: a specific attestation label if the device
    has one, *created this page* for the page creator, or else the date it was
    admitted (for example *Your other device (added Nov 3, 2026)*), with an
    **Admin** badge when the signed membership makes it an administrator;
  - another member by its host-verified email, or *Member 1*, *Member 2*, …;
  - *Device 1*, *Device 2*, … when the page has no matching member state;
- **route**: *Direct connection*, *Connecting*, or *Via the page's relay* with the reason the direct
  attempt failed (it timed out, or it failed).

## Where the links come from

The page's owner keeps them: a browser page's Worker (`createLogPeerLinks` in
`@tendriller/core/log-peers`, served by `shared/helpers/page-worker.mjs`) or a native agent's
process (`owner.rtc`, `openNativeLogPeers`). The owner serves the list as the owner method
`rtc.links` and pushes each change as `{ topic: 'rtc', links }`. A link row is
`{ peerId, connectionId, phase, kind, reason }`, with `phase` `connecting`, `connected` or
`failed`; a link that closes leaves the list. The report reads only that list. An owner that serves
no `rtc.links` (it refuses the method) makes the report `unavailable`.

## Register the page's session

After installing the application backend, register the same session once:

```js
tendril.application.install(createApplicationBackend(session));
tendril.transport.install(session);
```

This opens no session, link or network request. Registering the same session
again is harmless; replacing it with a different one in the same page is
rejected. The tutorial pages already register theirs.

```js
const off = tendril.transport.onChange(report => renderConnectionSummary(report));
const cached = tendril.transport.status();
const current = await tendril.transport.refresh(); // explicit, local read
// Remove this UI observer when its component is removed.
off();
```

Without a session whose owner serves its links, the report is **unavailable**.
Reports use anonymous link numbers and omit peer identities, addresses, SDP,
credentials, application payloads and exception messages. The report is capped
at 64 links (`limited: true` past that, or when a row is malformed) and uses
closed-vocabulary error categories (`timed_out`, `read_failed`,
`invalid_diagnostics`). `authenticatedPeers` counts the members with a direct
link, and is `null` before the first read.

`peer` is the only identity a report carries: `{ role, handle, label, email, administrator }`
with `role` one of `agent`, `own-device`, `member` or `unknown`. It comes from
an optional local `describePeer(peerId)` lookup, is re-evaluated on each status
read, and is validated (handle pattern, bounded control-free label, email
shape); anything else becomes `unknown`. The signing key never enters the
report.

The page runtime composes that lookup from two local sources. Its agent roster
supplies handles. When the installed source exposes owner `extensions` with
the `@tendriller/core/admission` extension (the tutorial templates compose it),
the runtime subscribes to its `admission` notices and reads `admission.state`
once on each explicit refresh, then matches the peer key to a signed admitted
member. The viewer's account is its own member's host-attested `accountId`; a
creator viewer, which created the page from the owner account, owns the page's admission accounts. A member with the
same account is the viewer's other device; any other member is named by its
attested email when present. `administrator` is the same signed membership fact
the Devices view badges (owner-account devices are administrators by default;
attested agents are not); the panel shows the same **Admin** badge, and the field
is `null` for peers absent from that state. Peers absent from that state stay anonymous. No
host request is made for any of this.

## What a link's route means

`kind: "direct"` is a connected link: DTLS authenticated the other member's device, whose key the
signed rendezvous named. `kind: "relay"` is a direct attempt that failed; that member's media does
not reach this device, and its data still syncs through the page's log service (the call room shows
it as **Relay (no video)**). `kind: "unknown"` is a link still connecting. An active link is not
delivery proof: establish remote observation through the receiving participant when a workflow
requires it.

## Native and SDK consumers

Keep `tendril agent run` running. These commands attach to a page's owner inside
it, read its links once, detach, flush output and exit; they do not open the signing store or
stop the owner. `tendril agent run` itself reports a change of the agent's links as
`{ peerLinks: { direct, connecting, relay } }` on its health line:

```sh
tendril --page notes status
# doctor also includes the sanitized transport report:
tendril --page notes doctor
```

For another native or browser consumer, use the same public SDK helper:

```js
import { createTransportDiagnostics, readTransportDiagnostics }
  from '@tendriller/core/transport-diagnostics';

const report = await readTransportDiagnostics(session, { signal });
// Optional: describe links locally (agent, own device or member); the key stays local.
const inspector = createTransportDiagnostics(session, { signal, describePeer: peerId => {
  const agent = agents.find(item => item.public_key === peerId);
  return agent ? { role: 'agent', handle: agent.handle } : null;
} });
const off = inspector.onChange(renderConnectionSummary);
await inspector.refresh();
off();
inspector.close(); // closes only this observer, never the owner or its links
```

Each local read has a five-second default deadline, configurable through
`timeoutMs` up to 30 seconds. Concurrent refreshes coalesce. A timed-out read
stays charged until it settles, so repeated clicks cannot accumulate owner
calls. A pushed list replaces the report at once, and a read that settles after a
newer push is ignored. Closing or cancelling the observer fences late reads.
There is no retry timer or polling loop.
