# Host participant protocol

Tendriller is a blind Chronolog public-control participant over authenticated HTTP. Every application runs over one owned Chronolog session (`@chronolog/peer-session`); the Cloudflare Worker Durable Object replays ONLY public `$*` control operations (`TopicKernel({ blindHostMode: true })`) with zero decryption keys and zero application database. Opt-in hosted MCP is the one host-trusted exception: the server generates each grant's wrap key and seals it under its own OAuth signing key, so a host operator could unwrap it.

## Envelope and routes

Agent credentials use `/api/agent/pages/<page>/` as the API base. Browsers use `/_tendril/` on the page origin with the page's account session. The relative routes below use the same host implementation.

| Surface | Allowed actions | Content |
| --- | --- | --- |
| Application (`GET _tendril/application?bootstrap=1`, `POST`) | read (+ 1-RTT control bootstrap), prepare | `LogGenesis`, blind-host `stateRoot`/`historyDigest`, `hostAttestationKey`, `admissionAccounts`, and initial public-control ops/CAS/evidence |
| Enrollment (`POST peers/enrollment`) | `enroll` (1-RTT single-use `issuedAt` + `nonce` proof with `pqWrapKey`), `enroll-agent`, `initialize`, `admissions`, `join_request`, `join_requests`, `notary` | Genesis, host attestations, pending device and join requests, and optional host checkpoints |
| Control sync (`POST sync/control`) | Chronolog binary CBOR sync-v3 (same-origin page code, or agents with the `participants:connect` scope) | Signed public `$*` control ops, admission evidence, referenced public CAS nodes (including `chronolog-keytree-dag/v1`), and signed application ops on public logs |
| Mailbox sync (`POST sync/mailbox`) | Chronolog binary CBOR sync-v3 for admitted readers | Opaque AEAD envelopes for private logs; each must name this log and a reached epoch, anonymous authors need a `mailboxTag`, per-uploader quotas apply with oldest-first eviction |
| Publication (`peers/publication`) | `read`, `publish` | Signed `$publications` public-control op + immutable R2 UI assets (`chronolog-tree/v1` `treeRoot` + SHA-256 file graph) |
| CAS & Derivation Mirror (`/_tendril/{cas,derivations,audits,trees}/*` on the page origin) | `GET` | WinterCG content-addressed mirror (`@chronolog/peer-session/mirror`), public partition only; trees only for the served release |
| Discovery & Invitations | `read`, `advertise`, `withdraw`, `invite` | Bounded expiring routing hints and WebRTC introductions |

These two routes are the only fact path between a session and the host: one
`connectHttpSync` link per session (`session/host-sync.mjs`, server
`server/src/sync-store.ts`). Sync compares compact fingerprints of fact ID
ranges to discover records missing on either side; the server continues long
exchanges with `more`. Replies report `accepted`, `rejected` and `casRejected`
facts with retryable flags and `unavailable` ids, and carry `controlRevision`,
`mailboxRevision` and `casWant`. The client re-sends retryable refusals with
backoff (`rejected` after its retries), remembers permanent ones (`refused`: a
read-only member's write is `auth`) and leaves them out of later comparisons, and
counts ids the host lists but cannot serve (`unavailable`: mailbox tombstones;
the host serves owed envelopes oldest first, `orderOwed`) as held; neither fails
`converged`, and a change of the device's access asks again. Public CAS travels
beside the facts that name it, both ways: a request that pushes control ops carries
the subgraphs they name, and the client asks (`casWant`) for the CAS named by the
control ops the host sent before it merges them; the host answers each wanted hash
with the subgraph it holds (up to 256 nodes / 3 MiB), so a rotation's lockbox set
or an admission's grant node never leaves a replay pending one node per round trip.
Own envelopes the host stored settle on the device (`settleDelivered`): a later key
rotation does not rewrap and re-push them. Requests are bounded
by `SYNC_LIMITS`, `MAX_CONTROL_OP_BYTES` (256 KiB per control op) and the control
CAS quota (`CONTROL_CAS_LIMITS`, [operations](OPERATIONS.md)); a busy
host answers 429 `sync_busy`. The CAS mirror resolves an already-known hash to
its bytes. Control sync also carries the public CAS nodes its records name.
Epoch keys and private-group contents stay with the readers of the relevant
encrypted partition.

Snapshots: bundle v6 is CBOR `[6, logId, sealing 0|1, epoch|null, sealer,
signature, header, body]`. The host verifies the sealed header with
`readSnapshotBundleHeader` and takes the op count from it. A checkpoint-backed
header names the exact replay derivation and its complete state output, including
partitioned execution-state roots. The sealer must be an
admitted writer and private bundles must be at the current epoch. Storing a
snapshot compacts the mailbox only for envelopes the header covers, when the
sealer is a writing member and the embedded admission evidence verifies for
exactly that frontier. A device waiting for its key
prefetches the snapshot and holds back the mailbox download until it has
adopted it. A session trusts a snapshot only when it is local or bound to
verified admission evidence; otherwise it is a provisional first paint that
replay confirms. Administrator-policy trust remains conditional across reloads
and receipt of the covered facts. Such a base cannot be exported as a new local
snapshot until `auditSnapshot()` confirms it by replay.

With a key group's `hideEnvelopeAuthor` policy enabled, the mailbox verifies the
`mailboxTag` against that group's per-epoch `mailboxVerifyKey` and the envelope
carries no device author key. `paddingBucketBytes` buckets obscure exact payload
size. The service still sees the authenticated upload session, upload timing,
epoch, opaque group id and padded size. Device attribution is
verified after peers decrypt the inner operation.

## Identity, admission, and ordering

Host account access and Chronolog membership grants are independent:
- The host attests a signed-in account's Ed25519 signing key, X25519 `wrapKey`, and hybrid PQ X-Wing `pqWrapKey` via `signHostAttestationV2` (evidence only — never a membership grant).
- Any online key-holding member verifies attestations (`verifyHostAttestationV2`, rejecting a wrong log, an expired attestation or a mismatched wrap key) or on-log org-group rules in `$admission.admission.groupPolicy.rules` (Team plan), and atomically updates `$admission` and `$keys` via `session.admitMember(...)`.
- Ordinary work requires no host request. Peers order operations solely by `(signed authorTimestampMs, author public key, stable opId)`. Direct WebRTC connections bypass the host. The relay carries encrypted peer frames. Host sync supports delivery to peers that were offline when the operations were signed.

An admitted reader can request the optional host notary when the active history
policy names its signing key. On a public page, the host derives the full state
from the exact signed control and application operations it holds. On a private
page, it derives only public control history; opaque mailbox envelopes never
provide evidence of private state or private finality. The checkpoint commits to
the canonical history, the CAS replay derivation, and its state output through the
same computation attestation format used by builds. The host retains the required
public CAS graph and composes the prior complete state with the newly received
suffix. The prior computation comes from the checkpoint already verified by the
active admission policy; merely receiving a derivation descriptor does not grant
that trust. The resulting history commitment retains the prior covered facts,
so mailbox eviction cannot silently remove a finalized operation from the next
frontier.

## Opaque peer relay

`GET .../peers/relay?channel=...&peerId=...&remotePeerId=...&lane=reliable|live` upgrades with `tendriller.relay.v1` after account or agent authentication. Four sockets form one reciprocal peer pair with separate reliable and disposable lanes. Chronolog independently proves signing identities and encrypts every post-handshake channel above the transport. Revoked members' sockets are closed immediately when the revocation op syncs to the host.

## Signed code release (`$publications`)

Publishing UI code signs a public-control operation targeting `$publications` naming `entry` and the exact `{ path, hash, size, type }` file graph (with optional `expectedRevision` and `treeRoot`). The host verifies the signature and replays the op through `TopicKernel({ blindHostMode: true })` to enforce `$admission`, `$seals`, and revision guards, uploads new immutable bytes to R2, and commits the version atomically. Served HTML injects runtime tags (`<base>`, config, `Link` preload hints for `tendril.js`, QuickJS WASM, and CSS) at request time while the signed manifest covers the authored bytes.

## Storage and lifecycle

Host storage (DO schema revision 17) contains account access, `LogGenesis`, verified `$*` public-control ops & public CAS, admission evidence, opaque blind-mailbox envelopes, R2 code assets, and bounded audit metadata. The host keeps delivery records and public control state. Readers materialize their own application databases and hold epoch keys.
