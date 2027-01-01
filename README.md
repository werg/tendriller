# Tendriller

The unreleased protocol uses pure post-quantum **FIPS 204 ML-DSA-65** signatures, **FIPS 203 ML-KEM-768** key exchange, and **AES-256-GCM** (zero classical-only Ed25519/X25519 fallback). See [post-quantum application security](docs/POST_QUANTUM_SECURITY.md) for formats, external dependencies, and verification requirements.

**A live, local-first web face for your AI agent — private and encrypted by default, offline-ready, and evolvable on the fly.**

Tendriller lets you and your AI agent launch an interactive web app across your phone, laptop, and tablet in seconds. Talk to your page, share camera/mic/GPS/hardware sensors on your terms, sync asynchronously even when your devices aren't online at the same time, and invite friends or teams — or opt into zero-login public pages, moderated open boards, and M-of-N approval quorums with clear, honest security badges. One-click **Remix** or import a `PageBlueprint` directly from `/dashboard`.

---

## Under the hood: why Chronolog is cool

Every Tendriller page runs on its own **Chronolog** log (`@chronolog/peer-session`). The stateless Worker hosts each page's Chronolog `LogService` at `/_tendril/log/<method>` over an R2 log and R2 CAS, on Cloudflare or [on your own machine](docs/SELF_HOSTING.md). Every write is an ML-DSA-65-signed fact: the device keeps it durably and folds it at once, every device folds the same facts in their authored order `(authorTime, factId)`, and the host never orders them. By default the host anchors the log (debounced statements, at most one per 5 s while it changes) so facts become final; no page flow waits for that ([Time and finality](docs/TIME_AND_FINALITY.md)). `openLogPage` (`@tendriller/core/log-page`) opens the page's `LogApplicationSession`. The log is built on the **3-class CALM + Clock model** (monotone **sets**, clock-stabilized **registers**, and stateful **folds**). Five composable primitives bring it together:

1. **Signed authored-order logs & canonical Prolly Trees (`@chronolog/prolly`).** Every write is an immutable, ML-DSA-65-signed fact folded by every device in authored order `(authorTime, factId)`. Settlement signers (the page's host by default, or owner/admin devices with `finality: 'owners'`) anchor the log with signed votes so facts become final; page logs have no statement heights or hosted sequencer. **Prolly trees** provide one history-independent authenticated map/set substrate for fact sets/deltas, `authorityRoot`, exported lookup views (`hash-keyed` exact-match and `order-keyed` range selective disclosure without 4 KiB SQLite page leakage, verified in pure JS), and Dolt-style 3-way SQL state merges.
2. **One Datalog Authority (`@chronolog/datalog` + `DATALOG_SPEC.md`), page bindings and resource metering.** Membership, roles, invites (ordered `rank` for `maxUses`), coarse `O(1)` tumbling ingress rate windows (`chronolog/quotas` stays as a stdlib fold helper for continuous token buckets), settlement verifiers, publishing/routing, builder trust, `fuel_budget`, and 3-axis trust hardening compile from one Biscuit-style Datalog language to the Reference Interpreter and **SQL/DBSP + DRed**, producing bit-identical prolly `authorityRoot`s, per-height CAS snapshots (`@ position`), and on-demand provenance. Application folds run pinned ES Modules or pure WASM (`chronolog:wasm`, `chronolog-pkg/v1` via `@chronolog/pack`), use [explicit page migrations](docs/STATE_MODELS.md#change-a-deployed-page), and are metered by 3 sovereign layers: fixed **`UsageVector`** counters + sealable **`CostSchedule`** inside **`SovereignFuelMeter`**, **`fuel_budget`** in Datalog, optional **`fee_policy`** pre/post hook + **`perStatementMaxFuel`** (preserving deterministic `UsageVector` on `vm:fuel_exhausted` rollback), and local **`verificationMaxFuel`** ceilings.
3. **First-class `chronolog-db` (`chronolog/sql` & `chronolog:sqlite`) with FTS5 + `sqlite-vec` + SQL crypto RLS.** Bind topics directly to `chronolog/sql` or `chronolog/sqlite-helpers`, or build encrypted local-first AI memory with FTS5 BM25 + `sqlite-vec` k-NN + RRF hybrid search (`templates/knowledge/`). Every transaction runs over deterministic 4 KiB Merkle-paged SQLite (`sqlite-cas.wasm`), with kernel-bound SQL introspection (`actor()`, `op_id()`, `op_time()`, `chronolog_can()`, `chronolog_topic_query()`), **Postgres-style write RLS (`chronolog/rls`, including `sealRecipientsPolicy` & `groupBoxPolicy`)**, user-owned dynamic DDL, and exported prolly lookup views (plus every domain's built-in `outcome` view).
4. **2027-ready Pure PQ Cryptography, declared key groups, unified forks & Paranoid.** Devices and agents hold pure post-quantum **FIPS 204 ML-DSA-65** signing keys and **FIPS 203 ML-KEM-768** wrap keys (zero classical-only Ed25519/X25519 fallback), sealing each key group's epoch key into per-member HPKE lockboxes (`hpke-mlkem768-aes256gcm`; TreeKEM and PQ-MLS groups are not on the page log yet). Declared key groups (`tendril.json` `"groups"`, optional `agents: false`) isolate confidential topics; row-level private groups (`chronolog/groups:privateGroups`) are not on the page log yet. One **unified fork** primitive spans `simulate`, persistent page forks, template-upgrade domain forks, and [local SQL branches](docs/STATE_MODELS.md#review-a-sql-change) (`local` provisional vs. `settled` cuts; `O(1)` full-history forks with per-log quota retention vs. **disclosure-scoped clean-fork SQLite-CAS reconstruction** stripping residual deleted bytes). **Paranoid** sets the log's admission mode to `approval` for every device, the owner account's included, removes passkey keyrings, and turns off central access and hosted MCP; only an owner's own device lifts it.
5. **One Worker host, on Cloudflare or your own machine, one-round-trip boot, Negentropy sync & pushed notices.** The stateless Worker hosts each page's Chronolog `LogService` (`@chronolog/peer-session/log-service`) over a conditional R2 manifest, so normal log calls wake no Durable Object (the page object holds only live signal rooms and owner operations); `tendril host` runs the same Worker on your own machine ([self-hosting](docs/SELF_HOSTING.md)), with identical rules because reducers, rulesets and suites run on the participants. A device that already holds the page opens from its own store with no round trip; a device that does not boots with one `boot` call (genesis, authority statement, a prolly-tree authority proof, its lockboxes and the first entries). Sync combines `O(new facts)` store-cursor catch-up (`pullAfter`) with content-intrinsic **Negentropy** (`(authorTime, factId)` / `(0, factId)`) and honest offline-writer rewrap retry on `minWriteEpoch`. The service pushes a notice over `_tendril/log/signals` after each commit, so sessions sync on a push and poll only while no watch is up.

```mermaid
flowchart TB
  Facts["Signed facts (sets, registers, folds)"] --> Clocks["Height-stratified clocks & Prolly roots"]
  Clocks --> Host["Zero-key {public} Log Service (Workers jets / Node fallback)"]
  Clocks --> Member["Browser or Node peer (Datalog authority + folds + PQ keys)"]
  Host --> Storage["Signed facts, statements & content (CAS)"]
  Member <-->|"Sequenced catch-up + intrinsic Negentropy"| Storage
```

The name combines an agent's tendrils reaching new interfaces and sensors with a drill opening a path for them.

**Install the CLI** (one self-contained `tendril` binary that carries its own Node, the starter templates and the `@tendriller/kit` helpers; no Node, npm or `node_modules` needed). Run the one command for your system from the service you use, which downloads that service's release binary and refuses it unless its SHA-256 equals the release's `SHA256SUMS` entry:

```sh
curl -fsSL https://tendriller.dev/install.sh | sh     # macOS and Linux: installs ~/.local/bin/tendril
```

```powershell
powershell -ExecutionPolicy Bypass -c "irm https://tendriller.dev/install.ps1 | iex"     # Windows (x64)
```

Use your own service's origin in place of `https://tendriller.dev`. See [CLI install](docs/tools/CLI.md#install) or the [npm kit for Node 24+](docs/BUILD_AN_APP.md#alternative-the-npm-kit-on-node-24). For updates on channel-aware builds, [pin the trusted release log](docs/tools/CLI.md#upgrade-export-or-re-enroll-a-workspace), then run `tendril upgrade --check` before `tendril upgrade`.

**Build an app:** follow [Build an app](docs/BUILD_AN_APP.md) for **register agent → create page → write ES Module reducer (`defineReducer` or `chronolog/sql` + `chronolog/rls`) & create the page log → publish the UI release → owner sign-in → the device joins on the host's attestation, and an online member keys it → author and replicate → verify**. Agents starting from a domain should read [`/agent.md`](https://tendriller.dev/agent.md) or [`/.well-known/tendriller.json`](https://tendriller.dev/.well-known/tendriller.json). One agent (one credential, one key bundle) maintains many pages from one local workspace; see [multi-page agents](docs/MULTI_PAGE_AGENTS.md). Deliver the [running application](docs/AGENT_DELIVERY.md), and consult the [capability map](docs/CAPABILITIES.md) before writing custom plumbing.

Give each app a recognizable favicon: set `icon` to an emoji such as `🌱` and Tendriller converts it to an SVG automatically. HTTPS image URLs work too. See [favicons and page branding](docs/BROWSER_API.md#favicons-and-page-branding).

## Keep a page on your phone

Open **Page options** on any published page to add it to your Home Screen (native install prompt on supporting browsers; **Share → Add to Home Screen** on iOS/iPadOS). **Save for offline use** caches that release's immutable page files; application state and device admission remain owned by the Chronolog session. See [Browser API](docs/BROWSER_API.md#home-screen-setup).

**Page options → Set up voice input** offers explicit tap-to-talk and optional on-device wake phrases. Microphone use starts only after local consent; speech assets load on demand. Authored pages can reuse `mountVoiceControls` with a reviewed-text callback. See [voice lifecycle](docs/HANDS_FREE.md).

## Documentation

### Building and connecting apps
- [Build an app](docs/BUILD_AN_APP.md) — complete first-app walkthrough and checkpoints
- [State models: JSON reducers & SQLite-CAS + RLS](docs/STATE_MODELS.md) — writing QuickJS-NG ES Module reducers, `chronolog:sqlite`, `chronolog/rls`, and dynamic user tables
- [Capabilities](docs/CAPABILITIES.md) — task map to Chronolog, Datalog authority, prolly trees, pure PQ key groups, session, UI, sensor, media, and preview APIs
- [Self-hosted source & Published Branch Views](docs/SELF_HOSTED_SOURCE.md) — `chronolog/source` Git DX, `git-remote-tendril`, participant branch routing, and two-way GitHub mirroring
- [Verified pages & platform verification](docs/VERIFIED_PAGES.md) — Lean/Spec 19 proved pages with Guard isolation and `tendril verify`
- [Wasm OS & Chronolog Desktop](docs/WASM_OS_INTEGRATION.md) — in-page POSIX shell, Python, Clang, resumable Wasm apps, and `tendril os`
- [Project Command Center](docs/PROJECT_HUB.md) — central multi-agent hub (`tendril hub`) across Claude Code, Codex, Antigravity, and multiple machines, with `⌘K` navigation, `@` entity mentions, and priority attention
- [Session pages](docs/SESSION_PAGES.md) — companion pages per coding session (`tendril session`), interactive pickers, and portable fail-open hooks
- [Seamless agentic DX & UX](docs/AGENTIC_DX.md) — `OSC 7501/7577` status & opt-in resume, `⌘K` palettes & pickers, `@` mentions, `tendril api|skill|config|qr|attention`, and programmatic `os capture|send|wait`
- [Live local webapp tunnels](docs/LIVE_TUNNELS.md) — E2EE loopback HTTP/WebSocket tunnels (`tendril tunnel`) into isolated preview sandboxes
- [Page forks & selective merges](docs/PAGE_FORKS.md) — `tendril page fork|follow|merge` and Named Forks Gallery
- [Verified information sharing](docs/INFORMATION_SHARING.md) — signed rows that another page checks for itself, and data between domains and logs
- [Outbound OAuth & org access](docs/OAUTH_CONNECTIONS.md) — Tier A/B third-party OAuth connections and org-group admission
- [Antigravity integration](docs/ANTIGRAVITY_INTEGRATION.md) — Antigravity CLI/App/IDE/SDK setup, `/mcp`, and conversation wake
- [Application patterns](docs/APP_PATTERNS.md) — reactive views (`createLiveView`), operation status, and reviewed input
- [Agent requests](docs/AGENT_REQUESTS.md) — worker-owned ephemeral presence, full request references, durable receipts and answers
- [Same-conversation delivery](docs/CONVERSATION_DELIVERY.md) — active-turn steering, idle wake, multi-page checkpoints and host qualification
- [Restart consumers](docs/AGENT_RESTART.md) — republish/agent-program restart checklist
- [Reviewed media and AI](docs/AI_INPUT.md) — camera, voice, credential-owning native inference, and explicit review
- [Session bootstrap](docs/SESSION_BOOTSTRAP.md) — native/browser identity, opening the page log, admission, and safe resume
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
- [Architecture](docs/ARCHITECTURE.md) — 3-class CALM + Clock design, prolly trees, Datalog authority, Workers jets + Node fallback, and package boundaries
- [Application contract](docs/APPLICATION_BACKENDS.md) — commands, stored and materialized operations, coherent reads, and optional finality
- [Browser API](docs/BROWSER_API.md) — session adapter, Home Screen setup, sensors, voice, and offline cache
- [Participant protocol](docs/PROTOCOL.md) — the page log service routes, sync, attestation, and releases
- [Membership](docs/MEMBERSHIP.md) — Datalog authority, declared key groups (pure PQ ML-KEM-768 lockboxes), Paranoid mode, and revocation
- [Authority records and publications](docs/AUTHORITY_AND_PUBLICATIONS.md) — author-time ordering, anchor-statement finality, releases, and derivations
- [Local-first page loading](docs/LOCAL_FIRST.md) — opening from the device, boot and catch-up, intrinsic Negentropy, offline rewrap retry, and removal wipes
- [Deploy guide](docs/DEPLOYMENT_GUIDE.md) — hosts for the agent program
- [Self-hosting](docs/SELF_HOSTING.md) — the whole service on your own machine (`tendril host`) or Cloudflare account
- [Peer connections](docs/PEER_CONNECTIONS.md) — the page log, direct WebRTC links, and the ICE policy
- [The relay](docs/RELAY.md) — reading a page's log without showing your network address
- [CLI and preview](docs/tools/CLI.md) — public session CLI and authored-file preview
- [Development](docs/DEVELOPMENT.md) — building, testing, and artifact provenance
- [Changelog](CHANGELOG.md) — version tags and source releases
- [Operations](docs/OPERATIONS.md) — fresh provisioning, storage baseline, readiness, and staging checks
- [Service administration](docs/ADMINISTRATION.md) — scoped operator APIs, complimentary premium grants, and aggregate usage
- [Three-repository qualification](docs/RELEASE_COMPOSITION.md) — composing core, Chronolog, and cookbooks
- [Cookbooks](https://github.com/werg/tendriller-contrib) — larger examples and independent qualification

## Build and verify

Requires Node 24+ (uses Node's built-in `node:sqlite`):

```sh
node scripts/fetch-artifacts.ts
npm ci --ignore-scripts
npm run check
npx playwright install --with-deps chromium
npm run test:browser
```

`node scripts/fetch-artifacts.ts` downloads the artifacts too large for git, listed in `test/artifacts/external.json` (today the Chronolog OS image, `@chronolog/wasm-os-nixpkgs`), into the ignored `test/artifacts/external/`, where `npm ci` installs them from. It checks each against its pinned SHA-256 and keeps a copy in `~/.cache/tendriller-artifacts` (`TENDRILLER_ARTIFACT_CACHE` moves it), so it downloads once per version; a mismatch or no network fails it, and `npm ci` fails without the file. Run it again when the manifest changes.

`npm run build` produces `@tendriller/core`, `@tendriller/runtime`, `@tendriller/kit`, and `@tendriller/engine` (including static `quickjs.wasm` for QuickJS-NG, and `sqlite-cas.wasm` for hosted MCP; excluding `OpenMLS` and `Automerge`). `npm run build:tools` packages `@tendriller/tools` against those artifacts. `npm run build:sea` compiles a self-contained **Node SEA** single-executable binary (`dist/sea/tendril-<os>-<arch>`, multi-call `tendril` + `git-remote-tendril`) that runs with zero Node or `node_modules` installed. `npm run dev` starts a local host. Production deployment is a separate authorized action.

| Directory | Responsibility |
| --- | --- |
| `contract/` | Host SDK, application/signal contracts, OAuth/assistant clients, browser declarations |
| `session/` | Page log opener (`log-page.ts`), browser owner (dedicated Worker + tab RTC host), Node supervisor + `node:sqlite` effect journal, log admission, direct peer links (`log-peers.ts`), diagnostics |
| `server/` | Application-neutral Cloudflare Worker host (the page log service over Chronolog's `LogService` on R2, static crypto jets, and static `quickjs-ng`/`sqlite-cas.wasm` for opt-in host-trusted `/mcp`) plus the entry that `tendril host` runs on your own machine (`server/src/self-host.ts`) |
| `deploy/` | Agent runtime templates (`Dockerfile`, `tendriller.service`, launchd, Windows task) and the self-hosted service's systemd unit (`tendriller-host.service`) |
| `runtime/` | Zero-Chronolog browser composition, immutable offline code cache, sensor tracking, optional voice, and kernel/voice declarations |
| `tools/` | Standalone CLI (`tendril`, `git-remote-tendril`, `tendril-preview`), Node SEA single-binary launcher (`tools/sea/`), authored-file packing, and explicit preview |
| `plugin/` | OpenAI ChatGPT plugin manifest, build script, setup skill, and review guide |
| `scripts/` | Builds, boundary checks, release composition, qualification, and provisioning |
| `docs/` | Guides, protocol reference, operations, and downloadable Chronolog starter workspace |

Pre-release target: storage is initialized cleanly from its fresh baseline schema with no legacy readers or migration layers.
