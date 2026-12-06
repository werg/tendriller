# Verified sharing between Tendrils

A Tendril can use a limited result from another Chronolog without trusting a publisher or host to compute it correctly. Each participant verifies signed history from genesis. Source governance decides what facts and exports exist; the receiving Tendril decides what they permit locally. Native authority, replay and encrypted messaging use the same observation protocol. The Home receive-bridge milestone is qualified against a clean integration package; sequence-proof qualification remains a separate, incomplete matrix.

## General sharing

The public session API exposes `session.observations`: `defineExport`, `prepareExport`, `prepare`, `readNodes`, `verifyStep`, `receiveStep`, `share`, `export`, `verify`, `receive`, `connect`, `get`, `disconnect`, `withdrawExport` and `reconcile`. Prepared transfers have explicit `releasePrepared` ownership; resumable verification has `cancelVerification` cleanup. `followObservation` from `@chronolog/peer-session` adds a transport-independent bridge with retry and explicit cleanup.

```js
const projection = {kind: 'query', topic: '$directory', input: {kind: 'summary'}};
await source.observations.defineExport({
  name: 'summary', projection, recipients: [target.logId], disclosure: 'full-replay',
});
await target.observations.connect({
  name: 'directory', source: source.logId, projection, exportName: 'summary',
});
await target.observations.receive(await source.observations.share('summary', target.logId));
const result = await target.observations.get('directory');
```

Run `node scripts/examples/verified-sharing.mjs` for a standalone three-log example using only the public package. A device authority and project share into a Home view; both producers stop before Home verifies their retained packets. A second Home peer reconstructs the same view. Later authority evidence retracts a dependent note on both peers, while the project summary remains verified; redelivering the old packet cannot restore permission.

A small projection can have a large verification witness. Replay exports disclose their complete public history/code/CAS closure. They do not hide private application data merely because the returned result is small. Private Tendrils can share their public control partition with this profile.

Evidence joins across all observed projections of a source. A result is usable only when its verified coverage includes all source facts the receiver already knows. Incomparable coverage remains reconciling until replay or a new proof covers the union. Older proofs cannot erase newer knowledge. Receiving new evidence can retract maintained permissions and dependent reducer outcomes; it cannot erase previously delivered plaintext or keys.

Native authority and generic replay use canonical 64-operation CAS pages, compact
coverage commitments and bounded verification steps. Maintained sharing supports
up to 1,000,000 operations under the current exact knowledge-set profile; cold
verification remains linear in original history. `prepare` and `prepareExport`
return bounded packets, and `readNodes` supplies missing pages. A pending result
with no missing hashes means local work remains. Full `share`/`export` are bounded
conveniences; continuous `followObservation` uses paged transfer and releases its
leases and verification handles explicitly.

Replay supports root public logs or the public-control partition of private logs,
metered execution and observation-only dependency contexts. One verification
graph bounds depth, work and cycles across composed claims. Inline reducer proof
verification retains an aggregate work budget; a large maintained observation is
verified outside the reducer through scheduled continuations. Verified prefix
caches bind the complete source authority and external context, so a revocation
cannot reuse state computed under older authority. The verifier tracks observation
reads, including absent results, and new upstream evidence invalidates dependent
claims independently of intermediary delivery.

No profile accepts signed state as a computation shortcut. Foreign snapshots stay
pending until original history reproduces the result; serialized caches currently
replay retained originals too. A small output does not imply a small cold witness.


## Home device authorization and receive bridges

Personal Home's private access group selects owner devices. Newly prepared
organization Homes select ordinary Home administrators and exclude agents;
organization writers/readers do not receive this key automatically. Native
controllers and key custodians are separate roles. A controller quorum governs
authorization commands, but any access-group key holder can decrypt keys shared
through its bridges. Target enrollment explicitly explains this distinction.

Home is the first application of the general protocol. The genesis-pinned native
`$authority` lane records controller quorums, reusable device generations, scoped
revocation and explicit controller rotation. A device grant binds its signing and
ML-KEM keys, capabilities and permitted audiences; it need not be rewritten for
each child. The child's `$admission` policy maps that source capability to local
roles. Its fixed authorization query binds both device keys, generation, target
and capability. The Home connection carries no bearer recovery secret. Revoked
generations never revive through controller rotation; conflicting quorum-backed
successors make authority unavailable until governance can be resolved.

New Home roots are created by the owner's browser. Team Home setup offers an
explicit Create team Home action using this device as its first manager; optional
shared approval settings are available before creation. The host prepares the setup page and
checks a signed initialization binding; its OAuth account mapping is not a native
controller key. A personal Home starts with its owner device as its sole controller.
A team can choose additional manager devices and an approval threshold; OAuth group membership remains a separate classical
admission adapter. Initial device issuance carries the `member` capability and
explicit `invitations`/`messages` outbox rights. The browser retains the exact
proposal and endorsement operation ID before submitting. A threshold greater
than one remains pending until other controllers endorse the same proposal; the
setup UI exposes its exact value and digest. Reserving Home creates neither a
host-held founding key nor an implicitly authorized cloud participant. Optional
cloud adapters require a later explicit grant. This bootstrap and the downstream
Home cutover pass their native and desktop/phone browser lifecycle checks. An older host-founded Home cannot change its
immutable authority root in place: create an owner-founded Home and explicitly
relink its targets. Existing host/account mappings never manufacture a replacement
controller identity.

Home's **Devices & access** screen brings Home membership and connected-page
access together. A native grant may name `device`, the signing key of a Home
browser. Its page key remains separate. Home managers approve that association
as part of the exact signed grant; page callers cannot choose it implicitly.
Approvals offer “Group this page with this Home browser”; remote approvals can
leave the entry separate. Groups use signed keys, never labels, account metadata,
IP addresses or browser fingerprints. Separate profiles and storage resets create
separate browser identities. The association is a manager assertion, not hardware
attestation or proof that two keys occupy the same machine.

`retireDevice` needs the current controller quorum. Its tombstone disables
all grants naming that device, including later grants and grants carried across
controller rotation. Ungrouped grants use their own signing key as their group.
Reconnecting a retired group requires a new Home browser identity. Pending votes
are visible and do not claim removal is complete. Native retirement affects
conditional target authority when evidence reaches each target; independent
target grants and previously learned plaintext remain independent.

**Remove browser group** in the Home member list requests retirement and removes
Home membership in one reviewed workflow. The changes are not atomic; retry uses
the same native command. A manager device must first be retired through an
explicit manager-policy review. The connected-page group list can also retire
page access directly. Existing ungrouped entries stay separate until explicitly
reissued with an approved association; names never silently merge entries.

Known devices can be selected by name when changing managers. Existing access
is carried by default; explicitly clearing it previews the loss before signing.
Approval reviews describe the scope and privilege level. Exact commands, raw
keys, and imported requests remain available under technical settings. Retry IDs
derive from the complete canonical command digest, preserving the same request
after an uncertain reply. Closing a Home approval window settles the waiting
page promptly; cancellation keeps already-saved approvals and allows retry.

Home browser enrollment installs a **group receive bridge** on the target. An administrator verifies the Home root
and the exact current epoch of its private `homeAccess` group. The bridge
contains target keys encrypted to that epoch's derived ML-KEM recipient key,
plus an explicit receive permit. Its identifier and source group are stored in
Home's encrypted directory; there is no derived Home keyring, reusable recovery
secret, or secret in a URL. The current bridge profile supports private,
visible-history envelope groups. The pinned authority admission composition also
supports public logs, which need no encrypted key receipt.

Use the Home browser flow with an authorized custodian device. The native
`tendril home link <slug>` path additionally requires an attachment that already
holds the Home access-group key and can administer the target. An ordinary
workspace agent cannot satisfy this on default `agents: false` Homes; the CLI
must direct it to the Home browser instead of gaining custody implicitly.

Opening a linked target first requires a controller-issued device grant valid for that
exact target. An allowed browser origin is only a routing condition. Unknown
devices require an explicit Home controller decision showing the target and
exact device keys. Browser approval issues only `member` for that target, without
outbox rights; quorum proposals remain pending until independently endorsed.
A Home group holder opens the bridge inside its Worker and rewraps its keys into
an exact-recipient capsule. The target device independently verifies the permit,
source authority and source epoch, signs its own admission, and records its key
receipt. No administrator or agent must remain online after an admitted browser
has its keys; ordinary reads, durable writes and offline reload continue locally.

Native generation revocation retracts dependent target permissions. Source group
rotation expires bridges for the previous epoch. These are separate actions:
removing ordinary Home membership is not a native grant revocation. Independently
authenticated exposure facts survive permission rollback and establish target
rotation debt; target administrators rotate the affected keys before publishing
new encrypted content. Old ciphertext remains readable to its former recipients. Renew a stale
bridge from a currently authorized target administrator and Home device. A new
target device may wait for that renewal, while other authorized admitted devices
retain their own local capability. A source change not yet delivered cannot be
known by an offline target.

Browser enrollment always requires explicit approval on the target, naming both
the Home origin and source root. The source packet travels over an exact
Window/origin/nonce-bound exchange, never in the URL. Home activates its retained
bridge descriptor before acknowledging readiness; only then does the target
request native self-admission and finish the administrator handover. Evidence
continues flowing to open targets, including source changes during initial
admission. Old bearer enrollment fragments are discarded; there is no legacy
secret fallback. Old Home links must be explicitly relinked.

The target account mapping comes from the current administrator's verified
account or an explicitly selected owner account, not the first account in a
multi-account policy. Target administrators, agents, and independently granted
account/page passkey keyrings remain separately governed. Home revocation does
not revoke those separate grants. Waiting devices governed by Home are not
offered a host-attested passkey path that the target policy would reject.

## Proof-backed projections

The `risc0-sequence/v1` observation profile links reusable ML-DSA authentication receipts to a bounded attribute, authorization or records-snapshot projection. It uses a locally pinned transparent STARK verifier. The old device-only observation proof profile is rejected. Authenticating signed inputs does not by itself prove acceptance by arbitrary reducers; the selected profile determines that claim.

Historical authority receipts describe their original guest semantics. Current authority proof observations fail with `OBSERVATION_AUTHORITY_PROOF_UNQUALIFIED`, including authority programs wrapped in generic sequence projections. The current pinned authority, interpretation, admission and request-ledger composition needs matching guest images and receipts before that path is enabled. Qualified closed records and signed-update proof profiles remain available. Historical receipts do not qualify changed images, and a clean Home integration package does not establish complete ZK or release qualification.

Home uses a sealed authority program, its pinned interpretation/admission composition, and general signed-history replay exports for group and bridge queries. Authority and outbox commands use the same request ledger, selected command plan, atomic execution and declared history admission as other programs. Message delivery retains canonical request identity and stable effect slots so a re-signed attempt cannot duplicate the logical message. Its admission, accepted writes, source revocation and rejection of stale evidence remain separate positive tests. Full replay discloses its verification witness; it does not offer private-witness confidentiality. Enabling the optional proof path requires real ML-DSA-65 receipts, a pinned verifier, equivalent replay results, malformed-proof rejection, proof-system parameter review and measured Node/browser/workerd verification with fuel and memory bounds.

Observation verification distinguishes missing CAS pages from missing original signed inputs. `pending` can request bounded CAS chunks or continue local work. `requires-inputs` names the source and required fact IDs when its pinned interpretation cannot execute the current cut. The source must obtain those facts and prepare new evidence; browser and native flows surface that requirement and release the old verification lease instead of retrying an immutable incomplete packet.

The blind host retains verified replay observation and key-exposure facts independently of membership operations, including across restart, checkpointing and bootstrap. Host operational quotas still bound retained data and do not establish global completeness.

## Prerelease runtime boundary

The deterministic context is pinned by `quickjs-ng@0.32.0-chronolog.4`. This unpublished application changes its signing and wrapping formats directly and creates fresh roots. It provides no compatibility decoder or migration path for prior development data.

See the [reviewed design and implementation ledger](design/VERIFIABLE_INFORMATION_SHARING.md) for the precise contract, trade-offs and roadmap for broader proof programs and composition.

## Sequence-based private proofs

Chronolog's `docs/SEQUENCE_PROOFS.md` specifies private computation over original
signed operation sequences. Its `@chronolog/peer-session/kernel` API provides
`createSequenceProofVerifier`, `createSequenceRecordsGenesis`, and
`sequenceSnapshotCommitment`. Authentication receipts are reusable across narrow
queries; each query receipt must be linked to every required authentication
receipt. A computed snapshot is an independently proved derivative of operations,
not a state assertion trusted because an administrator signed it.

Separate evidence verification from use: `verifyEvidence` authenticates a bundle
against the selected source and program; retain its coverage in the source-wide
union even when incomplete, then require a result covering that union. `verify`
also checks an explicit coverage requirement for one-shot callers. No clock or
individual checkpoint authority supplies completeness.

Qualified observation profiles cover authored-content predicates and bounded
records queries and snapshots. Historical authority guest source implements its
original queries and snapshots. Current authority uses independent replay of its
pinned program and interpretation; its proof admission path awaits matching guest
and receipt qualification.
Authored signatures alone do not prove source acceptance. Record snapshots are
not native execution checkpoints. These standalone APIs do not automatically
activate Home admission, replace key custody, or accept arbitrary QuickJS/SQLite
or encrypted-history proofs. Consult Chronolog's implementation report for actual
proof qualification and measured costs before selecting a proof profile.

## Group messages and private invitations

`session.outbox` uses one authenticated, encrypted batch format for individual
devices and group epochs. A replay-verified `$keys` `currentEpoch` projection
supplies the group's derived ML-KEM `recipientKey`; `sendToGroup` checks it against
known evidence, and `open(packet, {group})` decrypts inside the owning Worker.
Rotation changes that key. Former holders retain access to old ciphertext, and a
sender cannot know an unseen rotation while offline.

Chronolog's exact-recipient invitation capsule pairs a target-admin receive
permit with encrypted epoch keys and maintained, independently replayed authority evidence. It
permits receiving specific keys before membership, then lets the named device
author its own admission and durable key receipt with administrators offline.
The permit grants no ordinary write or read capability. Potential key exposure
is retained before delivering the capsule, so revocation can create rotation debt.
The current profile supports visible-history envelope groups; bearer invitations
and offline rotation by nonadministrators are not implied. Home uses group receive
bridges and exact-recipient capsules for delivery. Their desktop/phone browser and native peerless lifecycle checks must run against
the same clean package composition. Current integration results and release
qualification are recorded separately from these protocol guarantees.
