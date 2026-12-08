# Authority records and signed publications

Tendriller's page log service is Chronolog's `LogService`. By default it holds no epoch keys: it stores and sequences signed facts, and application reducers, rulesets and suites run on the participants (central access and opt-in hosted MCP are the two ways the host holds key material; see the [protocol](PROTOCOL.md)). On Cloudflare Workers, the Durable Object stores

- the log's genesis (its domains, trusted issuers and sequencer) and pinned ruleset hash,
- verified public assertions and settlement statements,
- canonical **prolly-tree** chunks (`@chronolog/prolly`) for fact sets, settlement deltas, and `authorityRoot` snapshots,
- content (CAS nodes: ES Module/WASM packages, TreeKEM DAGs, lockboxes, release files' ciphertext on private pages), and
- short-lived join attestations signed by the page's log service key (`issueJoinAttestation`, bound to `logId` and `expiresAtMs`; evidence only).

Every authority, membership, routing, publishing, builder-trust, and `fuel_budget` decision is expressed in **one Datalog authority** (`@chronolog/datalog`, Biscuit-style surface syntax, specified in `DATALOG_SPEC.md`). On Cloudflare Workers, the Durable Object evaluates standard rulesets over native DO SQLite + prolly chunks using the statically bundled 75 KB pure-WASM Rust **`authority-jet.wasm`** (producing bit-identical `authorityRoot`s to the full SQL/DBSP+DRed evaluator, retaining per-height CAS snapshots for `@ position` queries, and generating minimal provenance proofs on demand). Custom Datalog rulesets, predicate programs, custom WASM reducers and dynamic WASM crypto suites (such as PQ-MLS) run on the participants; the log service (`/_tendril/log/*` on each page Durable Object, or `server/node-service.mjs` self-hosted) enforces the same rules on either tier. (Opt-in hosted MCP is host-trusted: the server generates each grant's ML-KEM-768 wrap key and seals it under its own OAuth signing key, and hosted MCP is refused on Paranoid pages.)

## Height-stratified clocks, settlement statements, and takeover fences

Every domain's clock (hosted sequencer, Raft CFT, Tendermint BFT, external notary, or clockless author-time) is an on-log **settlement contract** verified by Datalog rules. A page log runs on its log service's hosted sequencer; the other clocks (`consensus`) and history admission schedules (`admissionSchedule`) are not on the page log yet, and `tendril page init` refuses them with `page_setting_unported`. Because contracts and committees are themselves authority assertions, authority-clock verification is **height-stratified**: statement `h + 1` is checked strictly against authority state settled at height `h`.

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

## Records and log routes (`@tendriller/core/authority`)

Canonical Chronolog records (the log's genesis, signed facts, settlement statements, join attestations) are transported as `{ record: "<lowercaseHex>" }` via `authorityRecord` / `authorityRecordBytes`. The earlier host SDK calls (`application`, `prepare`, `enroll`, `enrollAgent`, `initialize`, `admissions`, `publication`, `publish`) are gone. A page opens its log with `openLogPage` (`@tendriller/core/log-page`) and speaks the log service's routes ([protocol](PROTOCOL.md#envelope-and-routes)):

| Route | Purpose |
| --- | --- |
| `GET _tendril/log/page` | The page's log id, the log service's key (`sequencerPublicKeyHex`), and the caller's account and role. |
| `POST _tendril/log/attest` | `{deviceHex}` → the page's join attestation for a signed-in account's device (an agent's `log/attest` names account `agent:<id>`). |
| `POST _tendril/log/<method>` | Chronolog `LogService` methods: `boot`, `selfAdmit`, `submitAuthorityFact`, `submitEntries`, `pullAfter`, `reconcileUnsequenced`, `putContent`, `getContent`, and the rest. |
| `POST _tendril/log/assets` | The files of a release, stored ahead of its `release` fact. |

Ongoing fact replication is `O(new facts)` sequenced cursor catch-up (`pullAfter`) verified by settlement statement prolly deltas, plus content-intrinsic **Negentropy** (`(authorTime, factId)` or `(0, factId)`) for entries the service has not sequenced. When the log's authority settles a change, the host updates its mirror of member accounts, open roles and organization-group rules, and reconciles the served releases. See the [host participant protocol](PROTOCOL.md).

## Signed code releases and routing

Publishing UI code is a signed `release` / `route` register assertion (evaluated through the same Datalog authority as membership, where `can(principal, action, resource) @ position` reports whether enforcement is `cryptographic` or `service`):

1. A device that holds the log's `bind` capability (owners and admins) signs a `release` naming `entry`, the exact `{ path, hash, size, type }` file graph, and its `chronolog-tree/v1` `treeRoot` (required so peers address, retain, and recover files by hash). A `route` (needs `admin`) and a `branch_policy` (admin only) choose which branch each participant is served and who may read it.
2. The files go to the host first (`POST log/assets`), where each is checked against its SHA-256. `session.publishRelease` then signs the `release` fact (`tendril page publish` and `npm run deploy` do both through the running agent program).
3. **Serving rule:** the host serves a branch's current release once its `release` fact settles on the page log (`servePageLogReleases`, run after every settled authority fact), and builds its branch view from the log's `release`, `route` and `branch_policy` registers and members. Before the page has a log, the host serves a granted agent's bootstrap release (`log/bootstrap-release`) until the log names one.

Release provenance claims (`claim(Builder, Drv, Tree)`, `derivation`) are not on the page log yet: a release on the log names no derivation, so `publication()` reports `reason: 'no_derivation'`. History-admission contracts (`signed-frontier`, `threshold-quorum`, `member-quorum`, `optimistic-challenge`, `merkle-anchor`, `pinned-checkpoint`) are not on the page log yet either.

## Derivations and claims

Checkpoints, authority indexes, reproducible builds, fork bootstraps, and ciphertext rewraps share one derivation model (`@chronolog/derivations`): a memoized pure function `hash(function, inputs, params, limits) -> output` vouched for by signed `claim(signer, derivation, output)` assertions, with on-log challenges and `claim`-revoking sanctions on verified mismatches.

Settlement certifies *which* facts are in a cut (via prolly-tree `delta` and coverage roots); claims certify *what* those facts compute. The two are never conflated. The log service never folds application state itself: checkpoint claims are signed by participants and published through the service's `publishCheckpoint`. Every checkpoint names its covered set by prolly-tree root so evidence stays compact regardless of history length.

## Live hot-swapping & URL-addressable facets

Every release is served immutably at `/_publications/<version>/` with per-file SHA-256 hashes in `_tendril/info` and entry `Link` preload hints for `tendril.js` and CSS. When a page mounts slots (`tendril.publication.mountSlot`) or facets (`tendril.publication.mountFacets`) and a new version arrives whose changed files all belong to owned slots/facets, the runtime hot-swaps only those modules without reloading WebRTC calls or losing local state.

## Served releases, private releases, and content

The host serves a release's files from its stored copies under `/_publications/<version>/` and `/_tendril/assets/<sha256>/<name>`. When the service worker recovers a pruned asset from a peer, it serves the bytes only if they match the release manifest's SHA-256. Other content travels through the log service (`putContent`, `getContent`): public content is stored as is, and private content is ciphertext under a key group's epoch key.

For **private releases**, public releases serve only the generic preloaded boot shell, Worker/WASM, `@tendriller/kit`, shared public dependencies, and any optional opt-in `publicBranding` / `publicAssets`. The bespoke app UI, CSS, private template params, `encryptedAssets`/`encryptedBlobs`, and confidential key-group branches are a key group's private release: each file is sealed under the group's epoch key (`app.content.put` with private visibility) and published as ciphertext CAS nodes on the log service. A reserved encrypted topic per private domain (`tendriller.releases[.<domain>]`, program `tendriller/releases`, administrators only) keeps each branch's current release record (entry, CSS, params, tree root, each file's content reference). It is bound on the first publish, and the host keeps only ciphertext. Members list and open releases through the `privatePub.*` owner extensions, and a branch of a declared group is invisible to devices outside it.

### Release retention

Release retention is not on the page log yet. The agent program does not run `attachReleaseRetainer` or `attachPrivateReleaseKeeper`, so no peer pins older releases' files by `treeRoot`, and `publication-history`, `publication-recover` and `publication-rollback` are refused with `session_command_unported`. The log keeps each branch's current release; republish an earlier tree with `publish`.
