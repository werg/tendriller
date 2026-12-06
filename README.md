# Tendriller

The unreleased protocol uses ML-DSA-65 authentication and mandatory ML-KEM-768 key exchange. See [post-quantum application security](docs/POST_QUANTUM_SECURITY.md) for formats, external dependencies and verification requirements.

**A live, local-first web face for your AI agent — private and end-to-end encrypted by default, offline-ready, and evolvable on the fly.**

Tendriller lets you and your AI agent launch an interactive web app across your phone, laptop, and tablet in seconds. Talk to your page, share camera/mic/GPS/hardware sensors on your terms, sync asynchronously even when your devices aren't online at the same time, and invite friends or teams — or opt into zero-login public pages, moderated open boards, and M-of-N multisig governance with clear, honest security badges. One-click **Remix** or import a secret-free `PageBlueprint` directly from `/dashboard`.

---

## Under the hood: why Chronolog is cool

Every Tendriller app runs on one owned **Chronolog** peer session (`@chronolog/peer-session`): a **flat timestamp-ordered CRDT log with hash-pinned ES Module reducers and built-in deterministic `chronolog-db` (SQLite-CAS)**. It brings everything together in five composable primitives:

1. **A flat, timestamp-ordered operation set with instant snapshot reopen.** Every write is an immutable, ML-DSA-65-signed operation ordered solely by `(authorTimestampMs, author, opId)` — no hash-linked commit chains, no coordinator, no server-assigned sequence numbers. Local materialized snapshot caching (`materialized-cache`) and portable epoch-encrypted snapshots (`exportMaterializedSnapshot`) let cold tabs and ephemeral Hosted MCP calls reopen in **O(1)** (or suffix-only replay) while automatically rewinding cleanly on late out-of-order arrivals. A snapshot from elsewhere is trusted only when it is local or bound to verified admission evidence; otherwise it is a provisional first paint that replay confirms (`snapshotProvisional`, `settleProvisionalSnapshot()`).
2. **Hash-pinned ES Module topic reducers (`$reducers`), declarative `defineReducer`, & kernel-enforced `$seals`.** `$reducers` maps each topic to a content-addressed ES Module (`cas:sha256-...`) running in deterministic QuickJS-NG WASM with deep-frozen inputs, `ctx.can()`, `ctx.reject()`, `chronolog:crypto` (`crypto@4`: SHA-256, HMAC-SHA256, ML-DSA-65, WebAuthn P-256), and pre-flight `session.simulate()` / `tendril simulate`. Every consensus call is bounded by deterministic fuel (`limits.maxFuel`, one meter across QuickJS, host bridges and SQLite) and deterministic stack limits, never by a wall clock; `@chronolog/pack` builds deterministic `chronolog-pkg/v1` packages. Dry-run and hot-publish new reducers or SQL migrations live (`shared/helpers/live-evolution.mjs`, `tendril reducers publish`), or irreversibly lock specific reducer hashes and `frozen`/`append-only` JSON paths in `$seals`. Access, cross-topic invariants, live signals, and optional history admission are unified in `$admission` (`attestedAdmission`, `openAdmission`, `multisigAdmission`, or custom `createAdmission({ authorize, verify, admit })`).
3. **First-class `chronolog-db` (`chronolog/sql`, `chronolog/sqlite-helpers` & `chronolog:sqlite`) with FTS5 + `sqlite-vec` + SQL crypto RLS.** Bind topics directly to `chronolog/sql` for relational tables, use `chronolog/sqlite-helpers` (`defineSqlReducer`, `withDb`, `rowsToObjects`) for concise custom SQLite reducers, or build encrypted local-first AI memory with FTS5 BM25 + `sqlite-vec` k-NN + RRF hybrid search (kit helper `shared/helpers/hybrid-memory.mjs`). Every transaction runs over deterministic 4 KiB Merkle-paged SQLite (`sqlite-cas.wasm` — including FTS5 and `sqlite-vec` writes directly in `mode: 'user'`), with kernel-bound `actor()`, `op_id()`, `op_time()`, `chronolog_can()`, `chronolog_topic()`, `chronolog_topic_last_op()`, `chronolog_author_last_op()`, `chronolog_topic_query()`, read-only introspection tables (`chronolog_tx`, `chronolog_topics`, `chronolog_history`), **Postgres-style write RLS (`chronolog/rls`, including `sealRecipientsPolicy` & `groupBoxPolicy`)**, and safe **user-owned dynamic tables** (`CREATE TABLE` / `ALTER TABLE` / `DROP TABLE` as ordinary signed transactions).
4. **Hybrid PQ ML-KEM-768 E2EE, key groups, Key-Tagged TreeKEM, private groups, anonymous padded envelopes & portable blueprints.** Devices and agents hold ML-DSA-65 + mandatory post-quantum ML-KEM-768 (`ML-KEM-768 + X25519`, RFC 9180 HPKE) keys. Every distributed key is a **key group** (`chronolog/groups`): `$keys.groups.default` is the log key, and further envelope groups have opaque 64-hex ids that topics bind to via `$reducers.topics[t].group`. Each group is `flat` or $O(\log N)$ Key-Tagged TreeKEM (`distribution: 'tree'`) with its own policy: `minSuite`, power-of-2 padding (`paddingBucketBytes`), anonymous-author mailbox tags (`hideEnvelopeAuthor` + `mailboxVerifyKey`), `rotateOnRemove` and `maxOpsPerEpoch`. **Private groups** (`chronolog/groups:privateGroups` + `session.groups.*`) keep their membership sealed inside the encrypted partition and encrypt fine-grained rows with $O(1)$ adds, forward-secret removals, and `unsealRows()`; `session.sealFor()`/`unseal()` seal for named recipients. Stream media lazily over P2P via `session.content`; `tendril agent run` auto-pins recent content; the SW transparently recovers host-pruned `$publications` assets from peers; and `@tendriller/core/blueprint` + `/dashboard` **Remix** clone app logic/schema with zero private rows or keys.
5. **Strict blind-host control partition, encrypted app reducers & two-layer private publications + 1-RTT boot & enrollment + Hosted MCP.** On private logs, Tendriller's Cloudflare Worker Durable Object runs `TopicKernel({ blindHostMode: true })` over *only* public `$*` control topics (`$admission`, `$seals`, `$keys`, `$publications`, `$reducers`, `$mounts`, `$builders`) and relays *only* opaque AEAD envelopes (verifying `mailboxVerifyKeys` for anonymous envelopes) through one unified blind store-and-forward mailbox. Application reducers, SQL schemas, and topic names live in encrypted `chronolog.reducers.<group>` (never public `$reducers` or `control_cas`), with private reducer/path seals in `chronolog.seals.<group>`. Two-layer private publications serve a generic preloaded boot shell + Worker/WASM + `@tendriller/kit` + shared public dependencies from `$publications` while the bespoke app UI, CSS, template params, custom `encryptedAssets`/`encryptedBlobs`, and confidential key-group branches are a key group's private release (`chronolog.publications.<group>`: files that are the group's private content), whose opaque ciphertext the host's CAS mirror keeps while public `$publications` retains it. Cold browser boot loads genesis + control state in 1 RTT (`GET _tendril/application?bootstrap=1`) and enrolls in 1 RTT with a fresh single-use proof carrying its mandatory ML-KEM-768 `wrapKey`; afterwards every fact travels over one sync-v3 link. The CAS mirror serves only the public partition and only the served release's trees. Hosted MCP is the one exception to blindness: it is host-trusted, since the server generates each grant's wrap key and seals it under its own OAuth signing key (and is blocked in **Paranoid Mode**).

```
  ┌─────────────────────────────────────────────────────────────────────┐
  │                        Signed Operation Set                         │
  │   (authorTimestampMs, author, opId)  — flat CRDT, zero coordinator  │
  └───────────────┬─────────────────────────────────────┬───────────────┘
                  │ Public Control ($*)                 │ Encrypted Partitions
                  ▼                                     ▼
  ┌───────────────────────────────┐     ┌────────────────────────────────┐
  │ Tendriller Blind Worker Host  │     │  Admitted Browser / Node Peers │
  │ TopicKernel(blindHostMode)    │     │  Full TopicKernel (QuickJS-NG) │
  │ • $admission (auth/admit/org) │     │  • chronolog.reducers.<group>  │
  │ • $seals (control locks)      │     │  • chronolog.publications.<g>  │
  │ • $keys (PQ/TreeKEM/mailbox)  │     │  • chronolog:sqlite (4KiB CAS) │
  │ • $publications -> boot shell │     │  • private groups, RLS, source │
  │ • retained CAS -> ciphertext  │     │  • Direct WebRTC + WS relay    │
  │ (Zero keys / app data / UI!)  │     │  • Optional hosted MCP (in RAM)│
  └───────────────────────────────┘     └────────────────────────────────┘
```

The name combines an agent's tendrils reaching new interfaces and sensors with a drill opening a path for them.

**Build an app:** follow [Build an app](docs/BUILD_AN_APP.md) for **register agent → create page → write ES Module reducer (`defineReducer` or `chronolog/sql` + `chronolog/rls`) & initialize log genesis → publish signed UI → owner sign-in → 1-RTT enrollment & member admission (atomic `$admission` + `$keys` ML-KEM-768 lockboxes) → author and replicate → verify**. Agents starting from a domain should read [`/agent.md`](https://tendriller.dev/agent.md) or [`/.well-known/tendriller.json`](https://tendriller.dev/.well-known/tendriller.json). One agent (one credential, one key bundle) maintains many pages from one local workspace; see [multi-page agents](docs/MULTI_PAGE_AGENTS.md). Deliver the [running application](docs/AGENT_DELIVERY.md), and consult the [capability map](docs/CAPABILITIES.md) before writing custom plumbing.

Give each app a recognizable favicon: set `icon` to an emoji such as `🌱` and Tendriller converts it to an SVG automatically. HTTPS image URLs work too. See [favicons and page branding](docs/BROWSER_API.md#favicons-and-page-branding).

## Keep a page on your phone

Open **Page options** on any published page to add it to your Home Screen (native install prompt on supporting browsers; **Share → Add to Home Screen** on iOS/iPadOS). **Save for offline use** caches that release's immutable page files; application state and device admission remain owned by the Chronolog session. See [Browser API](docs/BROWSER_API.md#home-screen-setup).

**Page options → Set up voice input** offers explicit tap-to-talk and optional on-device wake phrases. Microphone use starts only after local consent; speech assets load on demand. Authored pages can reuse `mountVoiceControls` with a reviewed-text callback. See [voice lifecycle](docs/HANDS_FREE.md).

## Documentation

### Building and connecting apps
- [Build an app](docs/BUILD_AN_APP.md) — complete first-app walkthrough and checkpoints
- [State models: JSON reducers & SQLite-CAS + RLS](docs/STATE_MODELS.md) — writing QuickJS-NG ES Module reducers, `chronolog:sqlite`, `chronolog/rls`, and dynamic user tables
- [Capabilities](docs/CAPABILITIES.md) — task map to existing Chronolog, session, UI, sensor, media, and preview APIs
- [Application patterns](docs/APP_PATTERNS.md) — reactive views (`createLiveView`), operation status, and reviewed input
- [Agent requests](docs/AGENT_REQUESTS.md) — worker-owned ephemeral presence, full request references, durable receipts and answers
- [Same-conversation delivery](docs/CONVERSATION_DELIVERY.md) — active-turn steering, idle wake, multi-page checkpoints and host qualification
- [Restart consumers](docs/AGENT_RESTART.md) — republish/agent-program restart checklist
- [Reviewed media and AI](docs/AI_INPUT.md) — camera, voice, credential-owning native inference, and explicit review
- [Session bootstrap](docs/SESSION_BOOTSTRAP.md) — native/browser identity, genesis, admission, and safe resume
- [Agent delivery](docs/AGENT_DELIVERY.md) — provisioning, process lifetime, and completion evidence
- [Start from MCP](docs/MCP_AGENT_GUIDE.md) — using `tendril_guide` and account-linked `/mcp`
- [Connect ChatGPT](docs/CHATGPT_INTEGRATION.md) — plugin install, workspace sharing, and per-app consent
- [Cloudflare assistant](docs/CLOUDFLARE_ASSISTANT.md) — hosting and enrolling apps on `/mcp`
- [Troubleshooting](docs/TROUBLESHOOTING.md) — failing stages, safe retries, and next actions
- [Multi-page agents](docs/MULTI_PAGE_AGENTS.md) — one agent, one credential and one key bundle for many pages
- [Agents and grants](docs/AGENT_BINDINGS.md) — agent credentials, join codes, per-page grants and scopes
- [Test a release locally](docs/LOCAL_HOST.md) — verified local host, test owner, publication, and admission

### Reference and operations
- [Agent guide](agent.md) — concise agent workflow and Chronolog reducer recipes
- [Architecture](docs/ARCHITECTURE.md) — Chronolog central-pipe design, blind Worker host, and package boundaries
- [Application contract](docs/APPLICATION_BACKENDS.md) — commands, stored and materialized operations, coherent reads, and optional finality
- [Browser API](docs/BROWSER_API.md) — session adapter, Home Screen setup, sensors, voice, and offline cache
- [Participant protocol](docs/PROTOCOL.md) — blind public-control sync, authorization, and signed publications
- [Membership](docs/MEMBERSHIP.md) — `$admission`, `$seals`, `$keys` key groups (PQ ML-KEM-768, TreeKEM, anonymous envelopes), private groups, invites, paranoid mode, and revocation
- [Authority records and publications](docs/AUTHORITY_AND_PUBLICATIONS.md) — blind-host control sync, `$publications` code chain, and history admission
- [Peer connections](docs/PEER_CONNECTIONS.md) — discovery, invitations, direct WebRTC, and relay fallback
- [CLI and preview](docs/tools/CLI.md) — public session CLI and authored-file preview
- [Development](docs/DEVELOPMENT.md) — building, testing, and artifact provenance
- [Changelog](CHANGELOG.md) — version tags and source releases
- [Operations](docs/OPERATIONS.md) — fresh provisioning, storage baseline, readiness, and staging checks
- [Service administration](docs/ADMINISTRATION.md) — scoped operator APIs, complimentary premium grants, and aggregate usage
- [Three-repository qualification](docs/RELEASE_COMPOSITION.md) — composing core, Chronolog, and cookbooks
- [Agent onboarding acceptance](docs/AGENT_ONBOARDING_TEST.md) — cold-start domain evaluation
- [Cookbooks](https://github.com/werg/tendriller-contrib) — larger examples and independent qualification

## Build and verify

Requires Node 22.15+ (uses Node's built-in `node:sqlite`):

```sh
npm ci --ignore-scripts
npm run check
npx playwright install --with-deps chromium
npm run test:browser
```

`npm run build` produces `@tendriller/core`, `@tendriller/runtime`, `@tendriller/kit`, and `@tendriller/engine` (including static `emscripten-module.wasm` for QuickJS-NG and `sqlite-cas.wasm` for hosted MCP). `npm run build:tools` packages `@tendriller/tools` against those artifacts. `npm run build:sea` compiles a self-contained **Node SEA** single-executable binary (`dist/sea/tendril-<os>-<arch>`, multi-call `tendril` + `git-remote-tendril`) that runs with zero Node or `node_modules` installed. `npm run dev` starts a local host. Production deployment is a separate authorized action.

| Directory | Responsibility |
| --- | --- |
| `contract/` | Host SDK, blind-host control client, application/signal contracts, OAuth/assistant clients, browser declarations |
| `session/` | Browser owner (WebLock dedicated Worker + tab RTC host), Node supervisor + `node:sqlite` effect journal, v2 admission & participation, diagnostics |
| `collaboration/` | Multi-participant task-coordination ES Module reducer over `chronolog:sqlite` and client (`@tendriller/core/collaboration`) |
| `server/` | Application-neutral Cloudflare Worker host, blind except for opt-in hosted MCP: accounts, OAuth 2.1, `/mcp` gateway (host-trusted; QuickJS-NG + `sqlite-cas.wasm` in RAM), `TopicKernel({ blindHostMode: true })`, signed `$publications` R2 storage, introductions/relay |
| `runtime/` | Zero-Chronolog browser composition, immutable offline code cache, sensor tracking, optional voice, and kernel/voice declarations |
| `tools/` | Standalone CLI (`tendril`, `git-remote-tendril`, `tendril-preview`), Node SEA single-binary launcher (`tools/sea/`), authored-file packing, and explicit preview |
| `plugin/` | OpenAI ChatGPT plugin manifest, build script, setup skill, and review guide |
| `scripts/` | Builds, boundary checks, release composition, qualification, and provisioning |
| `docs/` | Guides, protocol reference, operations, and downloadable Chronolog starter workspace |

Pre-release target: storage is initialized cleanly from its fresh baseline schema (DO schema revision 16) with no legacy readers or migration layers.
