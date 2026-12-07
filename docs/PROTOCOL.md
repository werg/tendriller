# Host participant protocol

Tendriller is a zero-key Chronolog participant holding `{ 'public' }` over authenticated HTTP under the flow rule (zero `blindHostMode`). Every application runs over one owned Chronolog session (`@chronolog/peer-session`); each page Durable Object hosts Chronolog's persistent `LogService` (`/_tendril/log/*`) over DO SQLite and evaluates only public `$*` control operations with zero decryption keys and zero private application database (`server/node-service.mjs` hosts the identical `LogService` on Node 22+). Opt-in hosted MCP is the one host-trusted exception: the server generates each grant's wrap key and seals it under its own OAuth signing key, so a host operator could unwrap it.

## Envelope and routes

Agent credentials use `/api/agent/pages/<page>/` as the API base. Browsers use `/_tendril/` on the page origin with the page's account session. The relative routes below use the same host implementation.

| Surface | Allowed actions | Content |
| --- | --- | --- |
| Application (`GET _tendril/application?bootstrap=1`, `POST`) | read (+ 1-RTT control bootstrap), prepare | `LogGenesis`, blind-host `stateRoot`/`historyDigest`, `hostAttestationKey`, `admissionAccounts`, and initial public-control ops/CAS/evidence |
| Enrollment (`POST peers/enrollment`) | `enroll` (1-RTT single-use `issuedAt` + `nonce` proof with ML-KEM-768 `wrapKey`), `enroll-agent`, `initialize`, `admissions`, `join_request`, `join_requests`, `notary` | Genesis, host attestations, pending device and join requests, and optional host checkpoints |
| Control sync (`POST sync/control`) | Chronolog binary CBOR sync-v3 (same-origin page code, or agents with the `participants:connect` scope) | Signed public `$*` control ops, admission evidence, referenced public CAS nodes (including `chronolog-keytree-dag/v1`), and signed application ops on public logs |
| Mailbox sync (`POST sync/mailbox`) | Chronolog binary CBOR sync-v3 for admitted readers | Opaque AEAD envelopes for private logs; each must name this log and a reached epoch, anonymous authors need a `mailboxTag`, per-uploader quotas apply with oldest-first eviction |
| Publication (`peers/publication`) | `read`, `publish` | Signed `$publications` public-control op + immutable R2 UI assets (`chronolog-tree/v1` `treeRoot` + SHA-256 file graph) |
| CAS & Derivation Mirror (`/_tendril/{cas,derivations,audits,trees}/*` on the page origin) | `GET` | WinterCG content-addressed mirror (`@chronolog/peer-session/mirror`), public partition only; trees only for the served release. `derivations/<drvHash>` serves signed derivation claims (`build`, `publication`, `state`, `control`, `checkpoint`; Chronolog `SignedClaim`), `audits/<outputHash>` audit claims keyed by the audited output |
| Persistent Log Service (`/_tendril/log/*` on page origin; `/log/*` on Node 22+) | `GET /capabilities`, `POST /attest`, `POST /<method>` (`openLog`, `boot`, `submitEntry`, `pullAfter`, `reconcileUnsequenced`, `publishExportedView`, `proveGroupEpoch`, `exportLog`, `adoptLog`, `noteTakeovers`, …) | Chronolog's `LogService` (`@chronolog/peer-session/log-service`) backed by DO SQLite (`log_store`) or `node:sqlite`: 1-RTT boot, Prolly-tree proofs, content-intrinsic Negentropy, epoch-rotation rewrap, and genesis-declared sequencer takeover |
| History archive (`GET history/head`, `GET history/segment/<sha256>`, `GET peers/snapshot/<sha256>`; public logs) | read | The history head (manifest + tail, sync-v3 CBOR), immutable history segments and the snapshot by hash, each served only while the current manifest lists it ([History archive](#history-archive)) |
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
counts ids the host lists but cannot serve (`unavailable`: mailbox tombstones and
archived public ops, which come from the [history archive](#history-archive);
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
exactly that frontier. Compaction moves eligible original ciphertext into the
history archive; it does not certify computed state. A device waiting for its key
prefetches the snapshot and stages it as a candidate. Independent replay of the
original signed facts must reproduce its state before verified reads or exports
can use it. Admission evidence governs input selection; it does not certify the
snapshot's computation. Non-paranoid owners may explicitly present provisional
application data during replay, but that data cannot supply control decisions,
keys, receipts or outgoing effects. Local verified reuse remains bound to its
original inputs and execution context.

## History archive

Archiving reduces hot-store pressure while preserving original bytes in immutable
segments (`server/src/history-archive.ts`). Verified computation still requires
those original signed facts and their content. A cold client obtains them from
archives or peers and replays them independently. Already retained originals can
avoid duplicate transfer; a foreign snapshot cannot establish possession of them.

1. **Hot path.** The page object holds the latest snapshot, a coverage statement and
   the tail of recent ops. The host never forgets that a fact existed: an archived
   public op keeps its `mailbox_ops` row (op id, author, uploader, sequence) with no
   bytes and the hash of the segment holding it, so sync lists it (it is never
   re-offered), per-author quotas stay exact, and snapshot coverage, notarization
   and cold boot keep working.
2. **Cold path.** History leaves the page object for immutable content-addressed R2
   segments (`t/<tid>/history/<sha256>`, CBOR `{ format: 'tendril-history-segment/v1',
   logId, kind, firstSeq, lastSeq, ops }`), one archive for every kind of fact:
   - `ops` (public logs): every 256 hot public application ops, and evicted ones;
   - `control`: every 64 control ops as delivery copies; on a private log, covered
     control ops can leave hot storage for the archive. Bootstrap may deliver a
     snapshot candidate and a tail, while independent verification obtains and
     replays the original control facts from retained storage, the archive or peers;
   - `envelopes` (private logs): ciphertext envelopes evicted for space or covered
     by a stored checkpoint. The host stores the opaque bytes it already held.
   Eviction spills a row (`spill = 1`: outside the quota, bytes kept until the next
   archive pass writes them out); only past 32 MiB of waiting spill per table (no R2,
   or a failing archive) does eviction drop bytes, which `mailboxTrimmed` reports.
   Every archived row keeps its id, author, uploader and time with empty bytes and
   its segment's hash. The rows are re-checked inside the transaction that records
   a segment, after the R2 put: a row evicted, purged or archived meanwhile aborts
   the record and deletes the object. Segments are listed in one manifest:

   ```
   { format: 'tendril-history-manifest/v1', logId, revision,
     segments: [{ hash, kind: 'control' | 'ops' | 'envelopes', firstSeq, lastSeq, count, bytes, covered? }],
     stateSnapshot: { drvRef, outputRef: 'cas:sha256-<bundle>', claim, bundle, coversThroughSeq } | null,
     controlSnapshot: { drvRef, outputRef, claim, bundle, coversThroughSeq: 0 } | null,
     coverage: { ops: { throughSeq, count, dropped, closedThroughMs, operations, history },
                 control: { count, operations, history } } }
   ```

   The snapshot entry has the shape of a Chronolog derivation result: `drvRef` is the
   replay derivation the bundle header claims, `claim` is the sealer's signed
   `state` / `control` claim of it (a Chronolog `SignedClaim`, challengeable on-log;
   both null for an unproven cache), `outputRef` names the bundle and `bundle` is
   what its blind header states (sealer, epoch, roots, op count, size). The host
   refuses an upload whose claim does not verify (`verifyClaim` with the bundle
   scope), is not the sealer's, or does not state the header's derivation
   (`invalid_snapshot`). Coverage carries that derivation's content-addressed
   `operations` (the step's `chronolog-history/v3` delta) and cumulative `history`
   refs next to the host-local `throughSeq` / `count`: they are what the snapshot's
   drv inputs and "settled" mean for peers. They are null until the host holds the
   drv node (peers push it to the control or mailbox CAS).
   `coversThroughSeq` is the highest sequence through which every public op is
   covered by that snapshot; `covered: true` marks a control or envelope segment
   whose every fact the manifest's snapshot covers (control: the control bundle on
   a private log, the state bundle on a public one). Every segment change bumps
   `revision`, which every control sync reply carries as `historyRevision`.
   Complete-history readers load original archived bytes segment by segment: blind
   control replay, notarization, hosted MCP within its replay budget, and cold devices.
   Bootstrap may carry a snapshot candidate and a bounded tail, but its coverage never
   establishes possession of the originals. Consumers obtain covered signed facts from
   the archive or peers and independently replay them before accepting computed state.
3. **Closed frontier (history admission).** A member-authorized signed frontier closes
   the selected public history under the page's pinned admission policy
   ([History closing on open-write pages](LOCAL_FIRST.md#history-closing-on-open-write-pages)).
   The manifest reports that frontier; a host notary does not acquire authority to close
   it. A newly presented operation outside the closed selection can be refused as
   `closed`, while its author's retained original remains inspectable. Closing history
   changes inclusion, not retention or execution correctness. Original signed bodies
   remain available from the history archive and peers. Public control evidence does
   not finalize encrypted application state. Hosted MCP independently replays the
   original history within its declared budget; a served snapshot cannot repair
   unavailable originals or bypass that replay.
4. **Cold control CAS.** Public CAS nodes no longer needed by the hot control view can
   move into immutable `cas` segments. Their exact bytes remain recoverable by hash.
   A cold blind-control replay obtains original public operations and their required
   public content; it does not initialize authority from a foreign snapshot's state.
   Locally verified reuse remains bound to its originals and execution context. The
   host asks clients for a required CAS node only when it holds neither the hot nor
   the archived bytes.

Sync never reads the archive: the control scope lists archived ids (a sorted base
of the id set, rebuilt only when the archived set changes) but serves them as
`unavailable`, which clients count as settled. A client fetches what it lacks from
the archive instead. `GET history/head` is one sync-v3 CBOR message: `push` holds the
control ops no segment holds yet, then the public ops no segment holds yet (`meta.controlTail`
counts the control ones); `meta` holds `logId`, `stateRoot`, `historyDigest`,
`controlRevision`, `mailboxRevision`, `historyRevision` and `manifest` (the CBOR
manifest); `more` means the tail did not fit (read the rest by sync). The head has no
cursor, so it is identical for every reader: on a public-read page it is
`public, max-age=2` and the edge caches it by path alone. `history/segment/<hash>`
and `peers/snapshot/<hash>` are served at the edge only while the edge's current head
lists the hash (`public, max-age=60`, never `immutable`); anything else goes to the
page object, which checks the same membership and the reader's access.

Viewers and sync participants obtain original control facts and authorized application
or envelope facts from the head, archive segments and peers. Already retained originals
can avoid duplicate transfer. Snapshot coverage can prioritize a provisional presentation
and its background backfill, but it never proves that the client holds the original bytes
or that the claimed state is correct. Pending candidates require independent replay of
their covered facts. Private history remains reader-authorized and is not served through
the public edge.

A blocked author's ops are purged from the store, archived ones included; each
segment that held one is left out of the manifest at once and rewritten under a new
hash without them, and the old object is deleted. The edge may keep serving the old
segment for a bounded window of about 4 s: the 2 s edge-cached head plus the 2 s
per-isolate listing memo. No purge is sent (a Cache API purge is best-effort per colo
anyway); after the window every colo refuses the unlisted hash. Notarization and the hosted MCP
participant read the full public history segment by segment (`publicHistory`):
notarization keeps only the ops its checkpoint replays; hosted MCP replays at most
64 MiB in memory. Failed archive passes and failed D1 mirrors of a page's
public-read state (`open_readers`, `private_log`, which gate edge serving) are
retried from the page alarm until they succeed.

With a key group's `hideEnvelopeAuthor` policy enabled, the mailbox verifies the
`mailboxTag` against that group's per-epoch `mailboxVerifyKey` and the envelope
carries no device author key. `paddingBucketBytes` buckets obscure exact payload
size. The service still sees the authenticated upload session, upload timing,
epoch, opaque group id and padded size. Device attribution is
verified after peers decrypt the inner operation.

## Identity, admission, and ordering

Host account access and Chronolog membership grants are independent:
- The host attests a signed-in account's ML-DSA-65 signing key, mandatory ML-KEM-768 `wrapKey` via `signHostAttestationV2` (evidence only — never a membership grant).
- Any online key-holding member verifies attestations (`verifyHostAttestationV2`, rejecting a wrong log, an expired attestation or a mismatched wrap key) or on-log org-group rules in `$admission.admission.groupPolicy.rules` (Team plan), and atomically updates `$admission` and `$keys` via `session.admitMember(...)`.
- Ordinary work requires no host request. The default local-first interpretation orders operations by `(signed authorTimestampMs, author public key, stable opId)`; an application pins the interpretation that selects its exact inputs and derives its execution plan. Direct WebRTC connections bypass the host. The relay carries encrypted peer frames. Host sync supports delivery to peers that were offline when the operations were signed.

An admitted reader can request the optional host notary when the active history
policy names its signing key. On a public page, the host derives the full state
from the exact signed control and application operations it holds. On a private
page, it derives only public control history; opaque mailbox envelopes never
provide evidence of private state or private finality. The checkpoint commits to
the canonical history, the CAS replay derivation, and its state output through the
same computation attestation format used by builds. The host retains the required
public CAS graph and independently replays the original signed facts. It may reuse
process-local verified computation only while that reuse remains bound to its
original inputs and execution context. The admission policy qualifies selected
history and signer authority; it does not verify the state result. A received
derivation descriptor supplies no shortcut around that computation. The resulting
history commitment retains the prior covered facts,
so mailbox eviction cannot silently remove a finalized operation from the next
frontier.

## Opaque peer relay

`GET .../peers/relay?channel=...&peerId=...&remotePeerId=...&lane=reliable|live` upgrades with `tendriller.relay.v1` after account or agent authentication. Four sockets form one reciprocal peer pair with separate reliable and disposable lanes. Chronolog independently proves signing identities and encrypts every post-handshake channel above the transport. Revoked members' sockets are closed immediately when the revocation op syncs to the host.

## Signed code release (`$publications`)

Publishing UI code signs a public-control operation targeting `$publications` naming `entry` and the exact `{ path, hash, size, type }` file graph (with optional `expectedRevision` and `treeRoot`). The host verifies the signature and evaluates the public `{ 'public' }` partition to enforce `$admission`, `$seals`, and revision guards, uploads new immutable bytes to R2, and commits the version atomically. Served HTML injects runtime tags (`<base>`, config, `Link` preload hints for `tendril.js`, QuickJS WASM, and CSS) at request time while the signed manifest covers the authored bytes.

## Storage and lifecycle

Host storage (DO schema revision 20) contains account access, `LogGenesis`, per-page `log_store` records for Chronolog's `LogService`, verified `$*` public-control ops & public CAS, admission evidence, opaque blind-mailbox envelopes, R2 code assets, and bounded audit metadata. The host keeps delivery records and public control state. Readers materialize their own application databases and hold epoch keys.
