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
| CAS & Derivation Mirror (`/_tendril/{cas,derivations,audits,trees}/*` on the page origin) | `GET` | WinterCG content-addressed mirror (`@chronolog/peer-session/mirror`), public partition only; trees only for the served release. `derivations/<drvHash>` serves signed derivation claims (`build`, `publication`, `state`, `control`, `checkpoint`; Chronolog `SignedClaim`), `audits/<outputHash>` audit claims keyed by the audited output |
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
exactly that frontier. A device waiting for its key
prefetches the snapshot and holds back the mailbox download until it has
adopted it. A session trusts a snapshot only when it is local or bound to
verified admission evidence; otherwise it is a provisional first paint that
replay confirms. Administrator-policy trust remains conditional across reloads
and receipt of the covered facts. Such a base cannot be exported as a new local
snapshot until `auditSnapshot()` confirms it by replay.

## History archive

Compaction gives a fast default path; full history moves to a slower archive that
need not be fast (`server/src/history-archive.ts`). A client booting from a trusted
snapshot reads, authors, admits and rotates with no history fetch at all.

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
   - `control`: every 64 control ops as delivery copies; on a private log, the
     control ops the served control bundle covers then lose their hot bytes (the
     control tier: a device that trusts the bundle boots from it and the tail);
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
   Complete-history readers load archived bytes back segment by segment: the blind
   control replay (a cold rebuild, or a late op stamped before archived ones, which
   is folded in author-time order: the host never pins a frontier), notarization,
   the hosted MCP participant (64 MiB replay budget) and a cold boot without a
   trusted control bundle. With one, `application?bootstrap=1` carries the bundle and
   only the control ops it does not cover.
3. **Closed frontier (history closing).** Open-write pages close history behind a
   checkpoint ([History closing on open-write pages](LOCAL_FIRST.md#history-closing-on-open-write-pages)).
   Once admission evidence the host holds and its replay verified closes a frontier
   (`closedThroughMs`) under a `signed-frontier` policy whose signer is a member
   device or the agent program, every anonymous public op stamped at or before it
   loses its bytes: hot or spilled rows are emptied (`spill = -1`, the id stays),
   and each segment holding one is rewritten without it and the old object deleted.
   Member ops stay archived unless `$admission.historyClosing.evictMembers` is true.
   The manifest counts closed ops (`coverage.ops.dropped`). A frontier the host
   signs itself (the optional notary) closes nothing. Sync refuses a pushed op that
   sorts before the frontier and is not in the checkpoint (`closed`): every peer's
   history admission excludes it too. Control and envelope segments are never
   closed (the blind control replay reads them; the host cannot date ciphertext).
   The hosted MCP participant on a page with closed history boots from the page's
   served state snapshot (the checkpoint), adopted under the page's snapshot trust
   like any device's, and replays only the history the host still holds; it refuses
   (`public_history_closed`) only while no snapshot is served.
4. **Cold control CAS.** Control CAS nodes the verified control state no longer
   references move into immutable `cas` segments (listed in the manifest) and leave
   the hot store. On a private log with a served control bundle, the host replays
   control from that bundle's state (`BlindHostControlOptions.base`, built with
   `controlStateBaseFromBundle`), so its referenced set is the base plus later ops:
   a lockbox set the key chain pruned goes cold. Nothing is deleted. Replays from
   genesis (a late op stamped before the base, `replayStoredControl`, the hosted
   MCP runner) load cold nodes back, hash-verified and cached per isolate. The host
   asks clients (`casWant`) only for control CAS it holds neither hot nor cold.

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

A viewer (`readiness.role`) reads only the head (`readViewerFeed` in
`session/host-sync.mjs`, through `peers.fetchHistoryHead` / `fetchHistorySegment`),
merges the segments it has not merged (control first) and the tail, and skips every
op segment a snapshot it adopted covers (`lastSeq <= coversThroughSeq`). A sync
participant pulls the segments it lacks when a reply's `historyRevision` changes
(or the trust of its adopted bundle changes): control, then public ops or, for a
private log's readers once the mailbox is no longer held, envelopes; segments marked
`covered` are skipped while the session rests on a trusted bundle. The verifying
backfill of a provisional snapshot pulls the covered ones too. On a private log the
head and segments are served by the page object to readers only (never at the edge).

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
