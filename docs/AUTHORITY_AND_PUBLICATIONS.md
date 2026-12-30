# Authority records and signed publications

Tendriller's page log service is Chronolog's `LogService`. By default it holds no epoch keys: it stores and relays signed facts and anchor statements, and application reducers, rulesets and suites run on the participants (central access and opt-in hosted MCP are the two ways the host holds key material; see the [protocol](PROTOCOL.md)). On Cloudflare Workers, the Durable Object stores

- the log's genesis (its domains, trusted issuers and settlement signers) and pinned ruleset hash,
- verified public assertions and anchor statements,
- canonical **prolly-tree** chunks (`@chronolog/prolly`) for fact sets and `authorityRoot` snapshots,
- content (CAS nodes: ES Module/WASM packages, TreeKEM DAGs, lockboxes, release files' ciphertext on private pages), and
- short-lived join attestations signed by the page's log service key (`issueJoinAttestation`, bound to `logId` and `expiresAtMs`; evidence only).

Every authority, membership, routing, publishing, builder-trust, and `fuel_budget` decision is expressed in **one Datalog authority** (`@chronolog/datalog`, Biscuit-style surface syntax, specified in `DATALOG_SPEC.md`). On Cloudflare Workers, the stateless Worker evaluates standard rulesets over the page log's R2 store with the incremental SQL/DBSP+DRed evaluator (producing the same `authorityRoot`s as the Reference Interpreter, retaining per-height CAS snapshots for `@ position` queries, and generating minimal provenance proofs on demand). Custom Datalog rulesets, predicate programs, custom WASM reducers and dynamic WASM crypto suites (such as PQ-MLS) run on the participants; the log service (`/_tendril/log/*` on the stateless Worker, on Cloudflare or self-hosted) enforces the same rules everywhere. (Opt-in hosted MCP is host-trusted: the server generates each grant's ML-KEM-768 wrap key and seals it under its own OAuth signing key, and hosted MCP is refused on Paranoid pages.)

## Authored order and anchor statements

Every fact sorts by `(authorTime, factId)`, and its author signs its author time; the service orders nothing. Finality comes from **anchor statements** signed by the log's settlement signers, named in the genesis (`settlement`, optionally per domain). Each signer chains its statements and lists the facts it holds; a fact a quorum listed before closing its date is accepted, and one they closed past without listing it is refused as `late` and written again by its author's device. The service keeps and relays statements from any signer (they are entries: `submitEntries`, `pullAfter`); two different statements at one chain position are kept as equivocation evidence. A Tendriller page log's signer is the page's host by default (`notaryPolicy(anchorKeyHex)`, a `quietMs` of half a second, a statement every 5 s while entries keep coming, nothing while idle); a page created with `finality: 'owners'` is anchored by its owner and admin devices instead. Other clocks (`consensus`) and history admission schedules (`admissionSchedule`) are not on the page log. See [time and finality](TIME_AND_FINALITY.md).

## Records and log routes (`@tendriller/core/authority`)

Canonical Chronolog records (the log's genesis, signed facts, anchor statements, join attestations) are transported as `{ record: "<lowercaseHex>" }` via `authorityRecord` / `authorityRecordBytes`. The earlier host SDK calls (`application`, `prepare`, `enroll`, `enrollAgent`, `initialize`, `admissions`, `publication`, `publish`) are gone. A page opens its log with `openLogPage` (`@tendriller/core/log-page`) and speaks the log service's routes ([protocol](PROTOCOL.md#envelope-and-routes)):

| Route | Purpose |
| --- | --- |
| `GET _tendril/log/page` | The page's log id, the host's sign-in key (`issuerPublicKeyHex`), its anchor key (`anchorKeyHex`), the page's `finality` (`host` or `owners`), and the caller's account and role. |
| `POST _tendril/log/attest` | `{deviceHex}` → the page's join attestation for a signed-in account's device (an agent's `log/attest` names account `agent:<id>`). |
| `POST _tendril/log/<method>` | Chronolog `LogService` methods: `boot`, `selfAdmit`, `submitAuthorityEntry`, `submitEntries`, `pullAfter`, `compareCopies`, `putContent`, `getContent`, and the rest. |
| `POST _tendril/log/assets` | The files of a release, stored ahead of its `release` fact. |

Ongoing fact replication is `O(new facts)` cursor catch-up (`pullAfter`, opaque store cursors, entries plus anchor statements), plus content-intrinsic **Negentropy** (`(authorTime, factId)` or `(0, factId)`) for local entries the service lacks. When the host takes an authority change, the host updates its mirror of member accounts, open roles and organization-group rules, and reconciles the served releases. See the [host participant protocol](PROTOCOL.md).

## Signed code releases and routing

Publishing UI code is a signed `release` / `route` register assertion (evaluated through the same Datalog authority as membership, where `can(principal, action, resource) @ position` reports whether enforcement is `cryptographic` or `service`):

1. A device that holds the log's `bind` capability (owners and admins) signs a `release` naming `entry`, the exact `{ path, hash, size, type }` file graph, and its `chronolog-tree/v1` `treeRoot` (required so peers address, retain, and recover files by hash). A `route` (needs `admin`) and a `branch_policy` (admin only) choose which branch each participant is served and who may read it.
2. The files go to the host first (`POST log/assets`), where each is checked against its SHA-256. `session.publishRelease` then signs the `release` fact (`tendril page publish` does both through the running agent program).
3. **Serving rule:** the host serves a branch's current release once it holds the branch's `release` fact (`servePageLogReleases`, run after every authority fact it takes), and builds its branch view from the log's `release`, `route` and `branch_policy` registers and members. Before the page has a log, the host serves a granted agent's bootstrap release (`log/bootstrap-release`) until the log names one.

Release provenance claims (`claim(Builder, Drv, Tree)`, `derivation`) are not on the page log yet: a release on the log names no derivation, so `publication()` reports `reason: 'no_derivation'`.

## Derivations and claims

Checkpoints, authority indexes, reproducible builds, fork bootstraps, and ciphertext rewraps share one derivation model (`@chronolog/derivations`): a memoized pure function `hash(function, inputs, params, limits) -> output` vouched for by signed `claim(signer, derivation, output)` assertions, with on-log challenges and `claim`-revoking sanctions on verified mismatches.

Anchor statements certify *which* facts are in a final cut; claims certify *what* those facts compute. The two are never conflated. The log service never folds application state itself: checkpoint claims are signed by participants and published through the service's `publishCheckpoint`. Every checkpoint names its covered set by prolly-tree root so evidence stays compact regardless of history length.

## Live hot-swapping & URL-addressable facets

Every release is served immutably at `/_publications/<version>/` with per-file SHA-256 hashes in `_tendril/info` and entry `Link` preload hints for `tendril.js` and CSS. When a page mounts slots (`tendril.publication.mountSlot`) or facets (`tendril.publication.mountFacets`) and a new version arrives whose changed files all belong to owned slots/facets, the runtime hot-swaps only those modules without reloading WebRTC calls or losing local state.

## Served releases, private releases, and content

The host serves a release's files from its stored copies under `/_publications/<version>/` and `/_tendril/assets/<sha256>/<name>`. When the service worker recovers a pruned asset from a peer, it serves the bytes only if they match the release manifest's SHA-256. Other content travels through the log service (`putContent`, `getContent`): public content is stored as is, and private content is ciphertext under a key group's epoch key.

For **private releases**, public releases serve only the generic preloaded boot shell, Worker/WASM, `@tendriller/kit`, shared public dependencies, and any optional opt-in `publicBranding` / `publicAssets`. Only a publication of `main` puts those two there: on another branch the `publicAssets` are sealed into that branch's release, and a page that has no public shell yet gets one without either. The bespoke app UI, CSS, private template params, `encryptedAssets`/`encryptedBlobs`, and confidential key-group branches are a key group's private release: each file is sealed under the group's epoch key (`app.content.put` with private visibility) and published as ciphertext CAS nodes on the log service. A reserved encrypted topic per private domain (`[<group>/]tendriller.releases`, program `tendriller/releases`, administrators only) keeps each branch's current release record (entry, CSS, params, tree root, each file's content reference). It is bound on the first publish, and the host keeps only ciphertext. Members list and open releases through the `privatePub.*` owner extensions, and a branch of a declared group is invisible to devices outside it.

### Release retention

Release retention is not on the page log yet: no peer pins older releases' files by `treeRoot`. The log keeps each branch's current release; republish an earlier tree with `tendril page publish`.
