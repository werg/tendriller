# Browser attachment transport

The maintained browser path is one dedicated Worker per tab, connected through a
private transferred MessagePort. `session/browser.mjs` delegates attachment to
Chronolog's `connectTabWorkerOwner`; `session/worker.mjs` delegates ownership to
`serveTabWorkerOwner`. The protocol is `tendriller/tab-owner`.

This path has no P-256 attachment handshake or elected BroadcastChannel RPC route.
Earlier documentation described a replaced SharedWorker/elected-owner design.

## What an attachment authenticates

The page creates or explicitly receives its Worker and transfers a private port.
The owner assigns an endpoint and incarnation to that port, validates the
application/definition handshake and applies the attachment's capability policy.
A sibling does not gain access to the port by learning the profile or endpoint ID.

Each tab networks independently. Tabs sharing a profile use the same retained
IndexedDB data and Chronolog's store synchronization notifications; those
notifications are not an unauthenticated command interface. Direct MessagePort
traffic remains inside the browser's same-origin trust boundary. It does not
need a second application key-exchange protocol.

Network replication uses Chronolog's ML-DSA-65-signed peer handshake and
ML-KEM-768/HKDF/AES-256-GCM secure channel. Application operations and signals carry
ML-DSA-65 signatures. Private page operations also use the page's epoch encryption.
The local tunnel utility adds recipient-specific ML-KEM-768 envelopes inside signed
signals; see [Live tunnels](../docs/LIVE_TUNNELS.md).

## Same-origin code remains trusted

A private port and a Worker are isolation mechanisms, not browser attestation.
Malicious same-origin application code can request its own ordinary attachment,
interfere with availability, and access origin-owned storage where browser
permissions permit. Owner-bound endpoint identity does not independently verify
caller-supplied document, publication, run or source claims.

Use reviewed immutable publication code and separate origins or independently
enrolled signing profiles when code needs separate authority. Collaboration
commands replace caller-supplied source attribution with the owning endpoint's
context; the command's signer and on-log policy still determine authorization.
The full ML-DSA-65 identity is preserved in that attribution, with separate bounds
for public keys and SHA-256 application/operation identifiers.

## Lifetime and recovery

Closing an attachment retires that tab's endpoint, terminates its Worker and
closes its RTC resources. A non-persisted page departure uses the same retirement
path. A surviving tab remains independently attached and can continue networking.
Suspension and resume apply to the existing endpoint and do not invent a new
identity or retry a durable operation.

Transient host or network failures use bounded connection retries. They never
replace a retained signer. After uncertain work, inspect the original operation
reference before deciding whether another action is needed. A confirmed profile
wipe is explicit and first closes that tab's owner before deleting its local data.

Tests exercise private-port attachment, endpoint/incarnation scoping, source
attribution, per-tab lifetime, store synchronization and owner failure. Physical
browser tests separately qualify actual storage and RTC behavior. Node tests do
not establish mobile suspension, Internet NAT traversal or external-provider
security. See [Post-quantum security](../docs/POST_QUANTUM_SECURITY.md) for the
cryptographic scope and remaining platform dependencies.
