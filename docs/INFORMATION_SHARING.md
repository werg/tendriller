# Verified sharing between Tendrils

A Tendril can use a limited result from another Chronolog without trusting a publisher or host to compute it correctly. Each participant verifies signed history from genesis. Source governance decides what facts and exports exist; the receiving Tendril decides what they permit locally. Native authority, replay and encrypted messaging use the same observation protocol. Sequence-proof qualification remains a separate, incomplete matrix.

Scope on the page log: `session.observations`, `session.outbox` and `followObservation` are Chronolog's standalone session API (`createApplicationSession` from `@chronolog/peer-session`, as in `scripts/examples/verified-sharing.mjs`). A Tendriller page's session is a `LogApplicationSession`, which has no `observations` or `outbox`, so a page does not share verified results with another log through them yet. Home no longer uses receive bridges: it links pages with keyrings and a delegation (see [Home links](#home-links)). Copies follow their parent through family command facts ([page forks](PAGE_FORKS.md)).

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


## Home links

A Personal Home opens the owner's pages on a new device with no other device online. It does so
with keyrings: members admitted under `keyring:<scope>` whose keys derive from a 32-byte secret
(`contract/keyring.mjs`), sealed every key of the page like any member and holding the page's
owner-only declared groups.

- **Linking a page, automatically** (`keyring:home`): Home keeps an inbox key in its `access`
  group (an ML-KEM-768 key pair; `homeInbox.ensure` publishes its public half to the account at
  first setup, `_tendril/account/home-inbox`). The host names it to a private page's owner and
  agents (`homeInbox` in `_tendril/log/page`). Whoever administers the page and holds its keys (the
  agent that created it, or the owner's browser) makes the page's keyring secret, seals it to the
  inbox key for the host to keep (`_tendril/log/home-seal`, public ciphertext), and admits the
  keyring it derives (`session/log-home-keyring.mjs`). Home need not be open, and nobody clicks.
- **Linking a page by hand**: when Home has no inbox key yet, an administrator's tab of a private
  page offers **Connect to Home** and opens Home in a pop-up. The host confirms the page is the account's, at that origin,
  with that log. Home makes a secret for the page log, keeps it with the page's origin in its
  encrypted `access` group (the owner accounts and the recovery code; `agents: false`), and posts it
  to that exact origin after the page confirms the request; the page's Worker enrolls the keyring.
- **Opening a linked page**: a device of the account that joined the page but holds no key yet
  chooses **Open via Home**. Home posts the page's secret only to the origin it linked for that page
  log, and the device opens the keys sealed to the keyring (`admission.keyring.unlock`). For a
  page linked automatically, Home first confirms with the host that the page is the account's at
  that origin and log, fetches its seal, opens it with the inbox key, checks the keyring it derives,
  and keeps the secret in its `access` group. On a new device Home opens itself first (the
  account's copy at once, else a passkey or the recovery code).
- **Recovering Home** (`keyring:recovery`): see [Passkey unlock](PASSKEY_UNLOCK.md#home-authorization-and-encrypted-key-access).

Consequences: the secret opens only its page; anyone holding Home's access keys (the owner's
devices, the recovery code, and the host if recovery is kept with the account) can open every
linked page. Agents never hold Home's access group: they link the pages they create through the
inbox key, and `tendril home link` sends them to the browser otherwise. The host could hand a
creator a key of its own instead of Home's inbox key; in the default mode the host already vouches
for the account's devices, so this adds no trust in it. Removing the page's `keyring:home` member rotates its keys and ends the link; removing
Home's bookmark does not. Paranoid pages have no keyrings, so Home cannot open their keys; they still follow Home's list of people for roles.

## Proof-backed projections

The `risc0-sequence/v1` observation profile links reusable ML-DSA authentication receipts to a bounded attribute, authorization or records-snapshot projection. It uses a locally pinned transparent STARK verifier. The old device-only observation proof profile is rejected. Authenticating signed inputs does not by itself prove acceptance by arbitrary reducers; the selected profile determines that claim.

Historical authority receipts describe their original guest semantics. Current authority proof observations fail with `OBSERVATION_AUTHORITY_PROOF_UNQUALIFIED`, including authority programs wrapped in generic sequence projections. The current pinned authority, interpretation, admission and request-ledger composition needs matching guest images and receipts before that path is enabled. Qualified closed records and signed-update proof profiles remain available. Historical receipts do not qualify changed images, and a clean Home integration package does not establish complete ZK or release qualification.

Home no longer uses a sealed authority program, replay exports for group and bridge queries, or an outbox for delivery. It publishes its list of people as a Chronolog delegation that linked pages follow, and links pages with keyrings (see Home links). Full replay discloses its verification witness; it does not offer private-witness confidentiality. Enabling the optional proof path requires real ML-DSA-65 receipts, a pinned verifier, equivalent replay results, malformed-proof rejection, proof-system parameter review and measured Node/browser/workerd verification with fuel and memory bounds.

Observation verification distinguishes missing CAS pages from missing original signed inputs. `pending` can request bounded CAS chunks or continue local work. `requires-inputs` names the source and required fact IDs when its pinned interpretation cannot execute the current cut. The source must obtain those facts and prepare new evidence; browser and native flows surface that requirement and release the old verification lease instead of retrying an immutable incomplete packet.

The page's log service does not retain observation or key-exposure facts: a page's session has no `observations` yet. Host operational quotas still bound retained data and do not establish global completeness.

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

This section describes Chronolog's standalone session API; a page's `LogApplicationSession`
has no `outbox` (see the scope note at the top).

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
and offline rotation by nonadministrators are not implied. Tendriller pages do not use
receive bridges or capsules: Home's receive bridges are removed, and an invite on a private
page carries the page's keys in an invite keyring (`keyring:invite:<inviteId>`, derived from
the link's token), so the invitee opens the page with nobody online
([Session bootstrap](SESSION_BOOTSTRAP.md)). Release qualification is recorded
separately from these protocol guarantees.
