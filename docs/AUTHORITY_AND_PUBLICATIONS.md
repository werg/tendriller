# Authority records and signed publications

Tendriller's Cloudflare Worker Durable Object acts as a **blind public-control participant** in Chronolog. Its control store holds

- the canonical `LogGenesis`,
- verified public-control `SignedOperation` records for `$*` topics,
- verified public CAS nodes such as `$reducers` ES Module sources and Key-Tagged TreeKEM `chronolog-keytree-dag/v1` nodes,
- verified admission evidence and checkpoints, and
- short-lived host-signed admission attestations (`signHostAttestationV2`, domain `chronolog/host-attestation/v2`, bound to `logId` and `expiresAtMs`; evidence only).

It executes `TopicKernel({ blindHostMode: true })` over ONLY public-control operations to materialize `$admission`, `$seals`, `$keys` (including `mailboxVerifyKeys` for anonymous padded envelopes), and `$publications` — bit-for-bit identical to every full replica on the `public` partition, with zero epoch keys and zero encrypted application data. Control ops from non-members that the kernel rejects are not stored. (Opt-in hosted MCP is the exception to this blindness: it is host-trusted, because the server generates each grant's wrap key and seals it under its own OAuth signing key.)

## Host SDK operations (`@tendriller/core/authority`)

Canonical Chronolog records (`LogGenesis`, `SignedOperation`, `AdmissionEvidence`, `SignedHostAttestationV2`) are transported as `{ record: "<lowercaseHex>" }` via `authorityRecord` / `authorityRecordBytes`.

| Method | Purpose |
| --- | --- |
| `application({ bootstrap?: true })` | Read selection, optional prepared config, stored `genesis` (`null` before init), blind-host `stateRoot`, `historyDigest`, `currentEpoch`, `closedThroughMs`, `hostAttestationKey`, and `admissionAccounts`. Passing `bootstrap: true` (`GET _tendril/application?bootstrap=1`) returns initial `control: { publicOps, casNodes, checkpoints, revision }` in the same 1 RTT. |
| `prepare(configuration)` | Optional pre-genesis metadata (`publisherKeys`, `executionProfile`, `tools`). |
| `enroll(proof, invite?)` | Signed-in browser proves its ML-DSA-65 signing key and mandatory ML-KEM-768 `wrapKey` in **1 RTT** with a fresh single-use proof (`issuedAt`, `nonce`) at the exact page origin and receives a `signHostAttestationV2` attestation; the host rejects a wrap key that differs from the one it attests. |
| `enrollAgent()` | Granted agent receives a `signHostAttestationV2` attestation for its registered key bundle (ML-DSA-65, ML-KEM-768 `wrapKey`). |
| `initialize({ genesis, casNodes?, publicOps? })` | Store the creator's canonical `LogGenesis` and public CAS nodes once; validated via blind-host `TopicKernel` before commit. |
| `admissions()` | Read pending `signHostAttestationV2` records for keys not yet present in `$admission.members`. |
| `publication(id?)` / `publish(op, assets)` | Read the current (or historical) `$publications` receipt, or submit a signed `$publications` public-control op plus canonical base64 asset bytes not already in R2. |

Ongoing fact replication uses one sync-v3 link per session (`session/host-sync.mjs`,
`connectHttpSync` against the peer client's `syncEndpoint`). When `sync/control` changes the public control
state, the host prunes admitted attestations, reconciles on-log group policy
to D1, closes revoked peer sockets and reconciles the served release. See the
[host participant protocol](PROTOCOL.md).

## Signed code releases (`$publications`) & late-revocation reconciliation

Publishing UI code is just an ordinary signed public-control operation targeting `$publications` (`chronolog/publications` standard reducer):
1. A member with `publisher: true` or `administrator: true` (checked with `ctx.can('publisher')`) signs a public `$publications` op naming `entry` and the exact `{ path, hash, size, type }` file graph and the files' `chronolog-tree/v1` `treeRoot` (required: the publications reducer refuses a release without one, `publication_tree_root_required`, because peers address, retain and recover the files through it), with optional `expectedRevision`. Publishers compute it with `@tendriller/core/publication` `preparePublication`; a host-seeded version (a browser-first deploy, a fork's copied app) carries the tree the host kept for it (`seededVersion.treeRoot`), which the page's first browser signs on-log (`publishSeededRelease`).
2. `publish(op, assets)` verifies the signature, checks every file path and SHA-256 hash, replays the candidate op through `TopicKernel({ blindHostMode: true })` to enforce `$admission`, `$seals`, and revision guards, uploads new immutable bytes to R2, and commits the DO version atomically.
3. **Provisional vs. admitted host serving rule:**
   - **When `$admission.schedule` has an active history admission policy (`signed-frontier`, `threshold-quorum`, `member-quorum`, `optimistic-challenge`, `merkle-anchor`, `pinned-checkpoint`):** the host only advances the served release (`current`) to releases present in the *admitted* `$publications` state (including immediately after `notarizeBlindFrontier`). Releases authored in an earlier open scope can remain online while a newer release waits for evidence. The publish receipt says which (`served: false` while a release waits; `peers/publication` `read` by id reports it again), and `tendril page publish` prints the next step instead of reporting a served page. When the agent program's key is the `signed-frontier` signer (an agent-created page initialized with `--admission-schedule signed-frontier`), `tendril agent run` closes history over each new release itself, so the release is served without a manual `admission close` / `admission submit`.
   - **When `$admission.schedule` is `open` (default for offline-first apps):** the host serves `$publications.current` provisionally. If a late revocation arrives via `sync/control` with an authored time preceding a publisher's release and invalidates that release, `TopicKernel` re-materializes `$publications`. The host immediately restores the previous valid release or unpublishes the page, and closes the revoked peer's WebSockets. Bytes already downloaded remain on the receiving devices.

## Hosted notarization

A page may schedule `signed-frontier` with this host's attestation key. The
owner can advance it with `POST _tendril/peers/enrollment` and
`{"action":"notary"}`. A public checkpoint covers admitted application and
control operations through the reported author time. On a private page it
covers public control only. The host replays the original admitted operations,
including archived history, before signing a new result. A previous admission
checkpoint establishes inclusion policy, not correctness of its computed state.
Hosted notarization is bounded by the original-history replay budget (24 MiB);
a local participant can produce checkpoints when the hosted budget is exceeded.

Every checkpoint signs a public CAS reference (`coverageRef`) to the exact
covered operation IDs in the shared coverage format (`putCoverage` /
`readCoverageIds`), whatever the history size; there is no inline inclusion
list. Replicas and this host resolve it and check it against
`includedSetDigest` before the policy verifies the evidence. The evidence
record stays a few hundred bytes.

The signed history and replay output still need storage. A verified checkpoint
earns up to 4,096 additional control CAS nodes and 24 MiB above the ordinary
quota, within the host-wide per-page control CAS ceiling. Restore missing
original operations from a peer before advancing the frontier.

## Live hot-swapping & URL-addressable facets

Every release is served immutably at `/_publications/<version>/` with per-file SHA-256 hashes in `_tendril/info` and entry `Link` preload hints for `tendril.js` and CSS. When a page mounts slots (`tendril.publication.mountSlot`) or facets (`tendril.publication.mountFacets`) and a new version arrives whose changed files all belong to owned slots/facets, the runtime hot-swaps only those modules without reloading WebRTC calls or losing local state.

## Served trees, opaque encrypted blobs, and the CAS mirror

The page origin's `/_tendril/{cas,derivations,audits,trees}/*` mirror serves only the `public` partition. Only owners and publishers may write CAS. A `chronolog-tree/v1` tree is served as a page only when it belongs to the served release (`isServableTree`), with a sandboxing CSP, `nosniff` and private caching; any other tree or blob is delivered as an inert sandboxed attachment. When the service worker recovers a pruned asset from a peer, it serves the bytes only if they match the release manifest's SHA-256.

For **two-layer private publications** (`docs/design/PRIVATE_PUBLICATIONS_AND_REDUCERS.md`), public `$publications` serves only the generic preloaded boot shell, Worker/WASM, `@tendriller/kit`, shared public dependencies, and any optional opt-in `publicBranding` / `publicAssets`. The bespoke app UI, CSS, private template params, custom `encryptedAssets`/`encryptedBlobs`, and confidential key-group branches are a private release of the target key group: each file is the group's private content (convergent ciphertext chunks and an `chronolog-enc-blob/v1` manifest, public-partition CAS nodes), named by a release on the encrypted `chronolog.publications.<group>` (the same `chronolog/publications` reducer as `$publications`, bound with `config.contentGroup`, which requires every file's `content` reference and checks its group). The host keeps that ciphertext only while a public `$publications` `{ action: 'retain', key, roots }` names its manifests (an opaque random key per branch; the reducer bounds it to 32 keys, 1024 roots per set and the newest 3 sets per key, publishers only). Retained nodes live in R2 outside the replayed control CAS, count against the page's storage quota, are served through `/_tendril/cas` to the page's readers only, and are dropped once no retained set reaches them; the agent program keeps them recoverable from peers. Application reducers and topic names live in encrypted `chronolog.reducers.<group>` (never public `$reducers` or `control_cas`).

### Every retained release stays recoverable

The host keeps the files of the three newest versions; older releases come back from peers by their `treeRoot` (`tendril --page <slug> publication-recover <rev>`). The agent program is the always-on peer that holds them: for every release `$publications` retains (each branch's current release and history), it keeps each file as a pinned public CAS blob and the release's tree node in its CAS, once those bytes rebuild the signed `treeRoot` exactly. A release published from a live session already put its blobs there. A release published without one (`tendril page publish` / `npm run deploy` before the agent program runs) leaves a content-addressed copy of its files in the page's private workspace directory (`release-blobs/`), which the agent program moves into its CAS and then deletes.
