# Authority records and signed publications

Tendriller's Log Service acts as a **zero-key participant holding `{ 'public' }`** under Chronolog's flow rule — there is no `blindHostMode` fork in kernel semantics. On Cloudflare Workers, the Durable Object stores

- the canonical `LogGenesis` and pinned ruleset hash,
- verified public assertions and settlement statements,
- canonical **prolly-tree** chunks (`@chronolog/prolly`) for fact sets, settlement deltas, and `authorityRoot` snapshots,
- verified public CAS nodes (ES Module/WASM packages, Key-Tagged TreeKEM DAGs, derivation claims, and public-retention ciphertext manifests), and
- short-lived host-signed admission attestations (`signHostAttestationV2`, domain `chronolog/host-attestation/v2`, bound to `logId` and `expiresAtMs`; evidence only).

Every authority, membership, routing, publishing, builder-trust, and `fuel_budget` decision is expressed in **one Datalog authority** (`@chronolog/datalog`, Biscuit-style surface syntax, specified in `DATALOG_SPEC.md`). On Cloudflare Workers, the Durable Object evaluates standard rulesets over native DO SQLite + prolly chunks using the statically bundled 75 KB pure-WASM Rust **`authority-jet.wasm`** (producing bit-identical `authorityRoot`s to the full SQL/DBSP+DRed evaluator, retaining per-height CAS snapshots for `@ position` queries, and generating minimal provenance proofs on demand). Custom Datalog rulesets, predicate programs, custom WASM reducers and dynamic WASM crypto suites (such as PQ-MLS) run on the participants; the log service (`/_tendril/log/*` on each page Durable Object, or `server/node-service.mjs` self-hosted) is Chronolog's `LogService` and enforces the same rules on either tier. (Opt-in hosted MCP is the one host-trusted exception: the server generates each grant's ML-KEM-768 wrap key and seals it under its own OAuth signing key, and hosted MCP is refused under Hardened Data Path / Paranoid.)

## Height-stratified clocks, settlement statements, and takeover fences

Every domain's clock (hosted sequencer, Raft CFT, Tendermint BFT, external notary, or clockless author-time) is an on-log **settlement contract** verified by Datalog rules. Because contracts and committees are themselves authority assertions, authority-clock verification is **height-stratified**: statement `h + 1` is checked strictly against authority state settled at height `h`.

Each settlement statement commits:

- a **prolly-tree `delta`** root of newly received fact IDs (eliminating fixed inline batch-size caps),
- a watermark **`throughMs`** (`authored` order clamps late offline facts by default rather than dropping them; `arrival` order never rewinds), and
- exact committed dependency **`links`** pinning the authority statement plus any activated local-domain view cuts and imported foreign source-log positions (enforcing `maxLinkLag` deterministically; missing dependency evidence keeps evaluation pending rather than substituting another cut).

Every contract carries a **takeover clause** for failover:
- **Governed takeover** (immediate, M-of-N administrators) or opt-in **timed takeover** (named standby after a locally observed silent period `T`), verified against pre-takeover authority state.
- **Monotonic `recoveryFence`:** revoking a standby or recovery principal advances `recoveryFence` in the authority domain, blocking a revoked standby from resurrecting itself via a timed takeover anchored at an earlier height.
- **Competing takeovers:** two valid conflicting takeovers from the same pre-takeover epoch halt advancement as a **takeover conflict** instead of silently picking by arrival order.
- **Committee finality protection:** Raft/Tendermint contracts that release irreversible effects prohibit any weaker takeover from superseding a certified prefix.
- **Supersession vs. equivocation:** old-epoch statements arriving after a valid takeover are fenced as **superseded** without falsely accusing or slashing an honest partitioned primary; slashable **equivocation evidence** requires two conflicting statements signed by the *same epoch's committee* at the same height.

## Host SDK operations (`@tendriller/core/authority`)

Canonical Chronolog records (`LogGenesis`, signed facts, settlement statements, `AdmissionEvidence`, `SignedHostAttestationV2`) are transported as `{ record: "<lowercaseHex>" }` via `authorityRecord` / `authorityRecordBytes`.

| Method | Purpose |
| --- | --- |
| `application({ bootstrap?: true })` | **1-RTT boot:** returns genesis, latest authority statement, and — for a returning authenticated principal — latest settlement statements for readable domains, a prolly-tree authority proof (`authorityRoot`, pure-JS verifiable), and the best acceptable checkpoint claim (`GET _tendril/application?bootstrap=1`). An unauthenticated new device receives public genesis and public authority state in RTT #1 and self-admits in RTT #2. |
| `prepare(configuration)` | Optional pre-genesis metadata (`publisherKeys`, `executionProfile`, `tools`). |
| `enroll(proof, invite?)` | Signed-in browser proves its ML-DSA-65 signing key and mandatory ML-KEM-768 `wrapKey` in **1 RTT** with a fresh single-use proof (`issuedAt`, `nonce`) at the exact page origin and receives a `signHostAttestationV2` attestation; the host rejects a wrap key that differs from the one it attests. |
| `enrollAgent()` | Granted agent receives a `signHostAttestationV2` attestation for its registered key bundle (ML-DSA-65, ML-KEM-768 `wrapKey`). |
| `initialize({ genesis, casNodes?, publicOps? })` | Store the creator's canonical `LogGenesis` and public CAS nodes once; validated through the `{ 'public' }` evaluator before commit. |
| `admissions()` | Read pending `signHostAttestationV2` records for keys not yet admitted. |
| `publication(id?)` / `publish(op, assets)` | Read the current (or historical) release receipt, or submit a signed release assertion/op plus canonical base64 asset bytes not already in R2. |

Ongoing fact replication uses one unified sync link per session (`session/host-sync.mjs`): `O(new facts)` sequenced cursor catch-up verified by settlement statement prolly deltas, plus content-intrinsic **Negentropy** (`(authorTime, factId)` or `(0, factId)` under Hardened Metadata) for unsequenced and P2P sets. When public authority state changes, the host prunes admitted attestations, reconciles on-log group policy to D1, closes revoked peer sockets, and reconciles the served release. See the [host participant protocol](PROTOCOL.md).

## Signed code releases, routing, and late-revocation reconciliation

Publishing UI code is a signed `release` / `route` register assertion (evaluated through the same Datalog authority as membership, where `can(principal, action, resource) @ position` reports whether enforcement is `cryptographic` or `service`):

1. A member holding `publisher` or `administrator` capability signs a release naming `entry`, the exact `{ path, hash, size, type }` file graph, and its `chronolog-tree/v1` `treeRoot` (required so peers address, retain, and recover files by hash). Policies that require reproducible builds or accepted source commits express that directly in Datalog via `claim(Builder, Drv, Tree)` or a domain's built-in `outcome` / lookup view at the last settled and verified cut.
2. `publish(op, assets)` verifies the signature, checks every file path and SHA-256 hash, validates the candidate against the `{ 'public' }` authority (enforcing admission, seals, and revision guards), uploads new immutable bytes to R2, and commits atomically.
3. **Provisional vs. settled host serving rule:**
   - **Under an active settlement / history-admission contract (`signed-frontier`, `threshold-quorum`, `member-quorum`, `optimistic-challenge`, `merkle-anchor`, `pinned-checkpoint`, or committee clock):** the host advances the served release only when the release is admitted by the contract's `servable` state. While a newer release waits for evidence, `served: false` is reported and the prior admitted release remains online.
   - **Under an `open` clockless/provisional policy:** the host serves the current release provisionally. If a late revocation invalidates a publisher's release, authority re-materialization immediately restores the previous valid release or unpublishes the page and closes the revoked peer's WebSockets.

## Derivations, claims, and hosted public checkpoints

Checkpoints, authority indexes, reproducible builds, fork bootstraps, and ciphertext rewraps share one derivation model (`@chronolog/derivations`): a memoized pure function `hash(function, inputs, params, limits) -> output` vouched for by signed `claim(signer, derivation, output)` assertions, with on-log challenges and `claim`-revoking sanctions on verified mismatches.

Settlement certifies *which* facts are in a cut (via prolly-tree `delta` and coverage roots); claims certify *what* those facts compute. The two are never conflated. On Cloudflare Workers, the Log Service retains static `quickjs-ng` and `sqlite-cas.wasm` so public-domain checkpoints stay fresh even when every user peer is offline (checkpoint claims are signed by trusted participants and published through the log service's `publishCheckpoint`; the service never folds application state itself). Every checkpoint names its covered set by prolly-tree root so evidence stays compact regardless of history length.

## Live hot-swapping & URL-addressable facets

Every release is served immutably at `/_publications/<version>/` with per-file SHA-256 hashes in `_tendril/info` and entry `Link` preload hints for `tendril.js` and CSS. When a page mounts slots (`tendril.publication.mountSlot`) or facets (`tendril.publication.mountFacets`) and a new version arrives whose changed files all belong to owned slots/facets, the runtime hot-swaps only those modules without reloading WebRTC calls or losing local state.

## Served trees, opaque encrypted blobs, and the CAS mirror

The page origin's `/_tendril/{cas,derivations,audits,trees}/*` mirror serves only the `public` partition and public-retention ciphertext references. Only owners and publishers may write publication CAS; admitted writers may upload ciphertext under signed retention references. A `chronolog-tree/v1` tree is served as a page only when `servable` permits it (`isServableTree`), with a sandboxing CSP, `nosniff`, and private caching; any other tree or blob is delivered as an inert sandboxed attachment. When the service worker recovers a pruned asset from a peer, it serves the bytes only if they match the release manifest's SHA-256.

For **two-layer private publications** (`docs/design/PRIVATE_PUBLICATIONS_AND_REDUCERS.md`), public releases serve only the generic preloaded boot shell, Worker/WASM, `@tendriller/kit`, shared public dependencies, and any optional opt-in `publicBranding` / `publicAssets`. The bespoke app UI, CSS, private template params, custom `encryptedAssets`/`encryptedBlobs`, and confidential key-group branches are a key group's private release: convergent ciphertext chunks and `chronolog-enc-blob/v1` manifests named on encrypted `chronolog.publications.<group>`. The host keeps that ciphertext only while public retention assertions (`retain`) name its manifests (bounded to 32 keys, 1024 roots per set, and the newest 3 sets per key). Retained nodes live in R2 outside authority CAS, count against the page's storage quota, are served through `/_tendril/cas` to the page's readers only, and are collected once no retained set references them; the agent program pins them for peer recovery. Application reducers and topic names live in encrypted `chronolog.reducers.<group>`.

### Every retained release stays recoverable

The host keeps the files of the three newest versions; older releases come back from peers by their `treeRoot` (`tendril --page <slug> publication-recover <rev>`). The agent program is the always-on peer that holds them: for every retained release (each branch's current release and history), it pins each file as a public CAS blob and the release's tree node in its CAS once those bytes rebuild the signed `treeRoot` exactly. A release published without a live session (`tendril page publish` / `npm run deploy` before the agent program runs) leaves a content-addressed copy in the workspace's private `release-blobs/` directory, which the agent program imports into its CAS and removes.
