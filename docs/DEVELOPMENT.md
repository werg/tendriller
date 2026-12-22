# Develop and verify Tendriller

Use Node 24 or newer, `node scripts/fetch-artifacts.mjs` (the artifacts too large for git, `test/artifacts/external.json`, verified by SHA-256 and cached in `~/.cache/tendriller-artifacts`) and then `npm ci`. Core builds independently of contrib. There is one application contract and one fresh host storage baseline.

| Command | Result |
| --- | --- |
| `npm run build` | Build and package SDK, runtime and generic participant engine. Also writes the untracked `server/src/runtime-release.json`, so run it before `npm run typecheck` or the server tests in a fresh checkout |
| `npm run build:tools` | Package the session CLI, authored-file packer and explicit preview against built public artifacts |
| `npm run build:sea` | Build the self-contained single-file executable for this platform from the verified `build:artifacts` output and the pinned Node (`dist/sea/tendriller-sea-<os>-<arch>-<version>.tgz` and the unpacked `tendril-<os>-<arch>`; multi-call `tendril` + `git-remote-tendril`, zero Node/`node_modules` at runtime). Releases carry one per platform as the `sea-<os>-<arch>` role; see [tools artifacts](tools/ARTIFACTS.md) |
| `npm run build:artifacts` | Build all public archives |
| `node scripts/desktop-e2e-ci.mjs run --variant <name> --out <dir>` | One [Desktop browser scenario](DESKTOP_PEERS.md) with a packed service, real direct channels and signed shared edits |
| `npm run bump:chronolog -- --from-npm <version> --prune` | Download published `@chronolog/{peer-session,authority,pack}@<version>` tarballs from npm, validate clean provenance and lockfile `sha512` via `scripts/session-pin.mjs`, and update `test/artifacts/`, `package.json`, and `package-lock.json` |
| `npm run bump:chronolog -- --from-local ../chronolog --allow-dirty --prune` | Build and pin fresh local Chronolog tarballs for cross-repo dev iteration (never commit `-dirty` pins for release) |
| `npm run dev` | Build assets and run the local account/page host |
| `npm run dev:host -- --release FULL_SOURCE_SHA --open` | Run a verified release's packed host and assets with retained local storage and a synthetic owner; see [local release testing](LOCAL_HOST.md) |
| `node scripts/test-dev-host.mjs --artifacts /absolute/release-assets` | After sealing a release: verify local-host startup, synthetic browser sign-in, owner claim, assets and retained state across restart |
| `npm run test:onboarding` | After a build: validate the discovery documentation graph, generated combined guide and safe tutorial archive. Any edit to an onboarding document (`llms.txt`, the guides listed in `scripts/onboarding.mjs`, the tutorial files) makes the generated `server/public/llms-full.txt` and starter archive stale until `npm run build` regenerates them; the test fails on that staleness rather than passing silently |
| `npm run test:first-app -- --session-archive /absolute/path/to/chronolog-peer-session.tgz` | After `build:artifacts`: run the downloaded first-app tutorial against an isolated packed host and real Chromium |
| `npm run test:first-app:feedback -- --first-app-archive /absolute/tendriller-first-app-VERSION.tgz` | Qualify resident signed publication, explicit enrollment recovery and signal freshness on the selected public composition |
| `npm run test:chaos -- --seed N --steps 80` | After `release:artifacts`: seeded monkey testing of the first-app workspace (agent kills/pauses, offline browsers, reloads, publications) with replay and shrinking; see [chaos testing](CHAOS_TESTING.md) |
| `npm run check` | Contract generation, a committed-bootstrap freshness check (`scripts/check-bootstrap.mjs`: `scripts/tendriller-bootstrap.mjs` must equal what `scripts/build-bootstrap.mjs` generates, so regenerate and commit it whenever `scripts/bootstrap/` or a contract module it bundles changes), types, build boundaries, Node/Worker tests, independent package consumer and tools. Test files whose recorded inputs are unchanged since they passed are reused, not rerun; see [incremental checks](#incremental-checks) |
| `npm run check:build` | The build and static part of `check` (everything before the Node test suites), which CI runs once and shares with the test shards and the artifact job |
| `npm run test:sea` | The real-build executable tests (`scripts/test/sea/`): download the pinned Node, build the linux/darwin executables, run the host's one and verify the darwin signatures. Network-bound and minutes long, so outside `npm run check`; run by `check:release` and by the CI artifacts job before `release:artifacts` |
| `npm run check:release` | Core checks, the real-build executable tests (`test:sea`) and browser qualification |
| `npm run test:e2e:voice-controls` | Chromium, Firefox, desktop WebKit and mobile WebKit controls plus real AudioWorklet fixtures; deterministic inference |
| `npx playwright test --config runtime/test/app-helpers.playwright.config.ts` | Desktop and 320px phone chat/dashboard flows, draft reload, reviewed voice input, feedback and lifecycle regressions; deterministic voice adapter |
| `npm run test:e2e:speech-real` | Verified speech assets and real WASM/model inference, including wake-phrase and command fixtures |
| `npm run test:agent:acceptance -- --help` | Maintained fresh-agent domain/MCP evaluation with private owner controls and independent observations |
| `npm run test:idle:soak -- --config PRIVATE_JSON --state PRIVATE_DIRECTORY` | Actual 24/48h isolated staging residency and idle measurement; see [idle soak](IDLE_SOAK.md) |
| `npm run test:idle:metrics -- --config PRIVATE_JSON --state PRIVATE_DIRECTORY --probe` | Read-only Cloudflare analytics schema/access probe, without application traffic |

## Boundaries

Chronolog owns application execution, signing identity, local bytes, command attempts and replication. The ordinary host path is the page's log service, which stores and relays signed facts and anchor statements; facts order by their signed author time.
The optional Cloudflare assistant uses hibernating inbound sockets to route
approved operations to the existing application participants. The host verifies
published schemas and retains delivery state. Participants execute their own code. See [Cloudflare assistant setup](CLOUDFLARE_ASSISTANT.md). Browser composition exposes an installed session, signals and explicit host operations. Optional voice remains outside the kernel dependency graph.

Passive package imports and adapter installation open no database. The owning Worker
explicitly opens its retained device with `openLogPage` (`@tendriller/core/log-page`; the
starter Worker's `servePageWorker` does this), which opens the device's local storage and
the log state it kept; materialization then warms independently of the first command or
query and folds facts received from the log service. The fold is therefore not guaranteed
to stay idle until the page asks for data, and `session.status` reports its actual phase.
The public `/browser` import contains the page facade; `/worker` contains the protocol
owner. Heavy builtins (SQLite-CAS, the Linux machine) load the first time a program needs one
(Chronolog's `createBuiltinRuntime`); the host announces them for pages whose programs use them
(`server/src/log-builtins.ts`), and no page imports their WASM eagerly.

`@tendriller/core` publishes host/participant and browser contracts. The runtime archive contains exact code/assets plus kernel and voice declarations. The engine exports the generic Worker, its Durable Object classes (`TendrilS23`, `AgentHubS23`), account schema and public test fixture. Tools are a separate self-contained Node archive with `tendril` and `tendril-preview` executables and preview/pack/session exports.

Run `contract:generate` after executable metadata-schema edits. `contract:check` rejects stale generated files. `check:boundaries` examines source imports and built dependency graphs. It also enforces layering: `contract/` is the lowest layer, `server/` sits above it, and `session/` sits above both, so `server/src` and `contract/` never import `session/` (and `contract/` never imports `server/` or `runtime/`), and the built Worker graph contains no `session/` file. Pure code the host and the participant owners share (passkey keyring derivation and the Git source repository client) lives in `contract/`. The page's log service is `server/src/log-service.ts` (Chronolog's `LogService`, one per page; `test/log-service.mjs` is an in-memory one for tests); the anonymous-creation gate Durable Object is `server/src/creation-gate.ts` and the host attestation key and signing live in `server/src/host-attestation.ts`. The host has no control engine of its own: membership, roles and publication are decided by the log's on-log authority. `test:consumer` installs only public archives in an independent directory and checks runtime imports and strict declarations.

Each Tendriller tab owns its dedicated Worker attachment. Same-profile Workers
share IndexedDB and observe retained fact changes. The network-specific Web Lock
elects one discovery and relay owner. Local RPC waits and tab attachment lifetime
remain bounded independently of transport discovery.

## Verification

Use `test:contract` for wire filters and SDK semantics; `test:runtime-unit` for inert composition, capability/sensor lifecycle and immutable publication caching; `test:server` for real workerd authorization, controls, signed releases, storage CAS and restart. `test:tools` exercises public-session tooling and extracted artifacts. Browser tests cover actual runtime behavior, owner claim/origin boundaries, signed code serving and explicit speech use.

Suites size their worker pools by the memory the process may still use (`scripts/lib/test-workers.mjs`: the server suite up to 4 workers at 1.5 GiB each, the runtime browser suite up to 2 at 1 GiB), so a `systemd-run --user --scope -p MemoryMax=…` cap shrinks them; `TENDRILLER_TEST_WORKERS=<n>` sets the count. On a shared host run one heavy suite at a time.

The optional wake-word pipeline has separate real-model, PCM/AudioWorklet, consent,
and cross-tab lifetime checks. `scripts/qualify-speech-node.mjs` can run the exact
pinned WASM and fixtures without a browser; it cannot establish browser microphone
or Safari/iOS behavior. Keep the [physical-device matrix](WAKE_WORD_QUALIFICATION.md)
explicitly pending until actual devices have been exercised. Browser startup
failures and missing assets are failures, never passing skips for a release.

The application session's command/query/replication implementation is qualified in Chronolog and by independent contrib consumers. A static browser fixture does not establish RTC, convergence or database guarantees. The public host fixture permits combining those real boundaries without private imports.

The SQL tutorial browser gate runs with `node node_modules/@playwright/test/cli.js test --config test/e2e/browser-sql-opening.playwright.config.ts`.

See [authorization and storage verification](SECURITY_VERIFICATION.md) for the invariant-to-test map, required failure boundaries, mutation controls and the scope of the bounded models.

## Public Worker fixture

`@tendriller/engine/testing` initializes fresh synthetic accounts and pages inside the Cloudflare Vitest pool. `createTestPage({application:{id}})` exposes authenticated `api`, `ownerApi`, `asset(path)`, participant access, clock advance and actual Durable Object restart.

`hostTraffic` counts HTTP requests and request body bytes, excluding synthetic setup. Snapshot it around ordinary application operations to test host independence. `asset` lets consumers verify actual served HTML/JavaScript and historical immutable URLs after signed publication and restart.

An independently packaged workerd fixture can read `@tendriller/engine/testing-ratelimits` when constructing its Wrangler configuration. The engine archive pins these bindings in its provenance, so external tests use the host's current page/account traffic limits without copying their values.

## Checkpoints and releases

Every build writes exact source commit/tree, clean/dirty state and archive SHA-256 values to `dist/provenance.json`. The engine embeds portable Chronolog provenance and hashes. Independent qualification copies clean artifacts and verifies their hashes before installing; a branch name does not identify tested bytes.

Tools record the same source identity in `dist/tools-manifest.json`.
`release:artifacts` requires both proofs to match the clean checkout, checks the
actual packed metadata/exports and runtime bytes, and binds all four core
archives, the exact served starter and the pinned public Chronolog session in
`dist/composition.json`. It also creates a versioned first-app archive containing
the starter and local SDK/tools/session packages. `dist/manifest.json` binds the
composition, first-app archive and provenance files for immutable publication.

Commit and push incremental changes before publishing clean artifacts. A source build may update the tracked runtime manifest; include that generated update in a checkpoint, then rebuild from the clean tree.

The Public service workflow builds and checks once on Node 24 ([incremental checks](#incremental-checks)), seals a deployment
bundle into the manifest, then qualifies those same bytes in browser, exact-kit
and native jobs. Browser qualification runs the exact first-app kit in independent contexts and checks retained state, direct RTC and relay. PR and branch
jobs have read-only permissions and never publish or deploy. Push and PR events
both qualify, in separate full-ref concurrency groups, so one cannot cancel the
other's checks at the same source commit. Newer runs supersede older runs for the
same branch or PR; main push and manual promotion runs remain serialized without
cancelling an active promotion. Trusted branch qualification also supplies the
successful push/dispatch evidence required by branch previews. Only trusted main

## Release changelog, sunsetting & deploy-synced broadcasts

Notable changes are authored as one JSON file per change in `releases/entries/<YYYY-MM-DD>-<slug>.json` (one file per change avoids merge conflicts across parallel branches). Do **not** add an entry for routine bugfixes, test-only edits, copy tweaks, or internal refactors.

- **Allowed categories:** `feature`, `deprecation` (requires `sunset_at: "YYYY-MM-DD"`), `breaking`, `security`.
- **Sunsetting windows:** 7–14 days for experimental APIs, 30 days for stable public APIs, and immediate advisory + 24–72h (or immediate if actively exploited) for security issues. Once `sunset_at` elapses, remove the legacy path in a follow-up PR with a `breaking` entry whose `supersedes` points to the deprecation slug.
- **Zero-secret deploy sync:** `npm run build` runs `scripts/release-changelog.mjs`, validating every entry against `contract/broadcasts.mjs` (`validateBroadcastInput`), rejecting any human UI audience (`dashboard`, `page_owners`, `page_all`), generating `docs/CHANGELOG.md`, and bundling `server/src/release-changelog.json` into the Worker. On deploy (staging, production, or self-hosted), `syncReleaseBroadcasts()` derives each entry's deterministic `bc_...` ID from its slug, idempotently ML-DSA-65-signs and inserts any unseen non-expired `broadcast: true` entries into `system_broadcasts` (once per isolate; 0 D1 queries on warm requests), updates `superseded_by` for `supersedes`, and never resurrects manually revoked rows.
- **Fallow-workspace catch-up:** The compiled changelog is served at `/changelog.md`, `/docs/CHANGELOG.md`, `/api/changelog` (`?since=YYYY-MM-DD`, `?since_core=VERSION`, `?category=...`), and MCP `tendril_guide(topic: "changelog")`. `tendril status` inspects installed `@tendriller/core` against `/api/service` and `.tendriller/agent/broadcasts.json`'s `lastSyncedAt` (14-day threshold), surfacing a `catchup` hint pointing to `tendril changelog`.
publishes, using `source-<full commit SHA>` release tags, with the manifest uploaded
last. Package versions may stay unchanged across source checkpoints; the existing
`v0.3.0-rc.17` release is never overwritten. Missing or different published bytes
fail closed; an interrupted publication can resume only with identical assets.

[Release administration](RELEASE_ADMINISTRATION.md) describes the separate approval
step after artifact publication. The release channel must authorize the exact
manifest before staging or production changes the host. A missing pin stops
the deployment. Publication is an explicit dependency of staging deployment. Both staging and
production restore the same manifest-bound deployment archive, check its entire
file graph and the engine/runtime/starter identities, and deploy the packaged
Worker with bundling disabled. They never rebuild deployment bytes. Staging
acceptance and MCP qualification consume that graph and both gate production.
Post-deployment MCP qualification downloads the originating run's artifacts;
manual/weekly MCP runs download and verify the checkpoint's public source-tagged
graph. Service discovery and packed SDK navigation embed the exact source-tagged
manifest/kit URLs. Do not move source tags or replace their assets. A workflow rerun
must reproduce the existing bytes or fail; it cannot silently replace a release.
The workflow's existing readiness, storage-schema, current-main and environment
gates still apply. No local check performs publication or deployment.

An upgrade keeps stored data everywhere. A change to a page's database is a new step in `server/src/storage-migrations.ts`, and a change to the accounts database is a new file in `server/migrations/`; neither ever edits an earlier one. The Durable Object classes (`TendrilS23`, `AgentHubS23`), accounts database and file bucket of a deployment are permanent. See [storage upgrades](OPERATIONS.md#storage-upgrades).

For a candidate spanning core, Chronolog, and cookbooks, use the [three-repository qualification guide](RELEASE_COMPOSITION.md).

## Onboarding as a public surface

The homepage, `agent.md`, `AGENTS.md`, ordered `llms.txt`, machine discovery at
`/.well-known/tendriller.json`, CLI `guide` and MCP `tendril_guide` all lead to
`docs/BUILD_AN_APP.md`. Discovery uses a separate document and HTTP Link headers;
the task-oriented `/.well-known/tendriller-capabilities.json` points to actual
imports, starter modules, guides and ownership boundaries. Neither catalog probes
device permissions. `docs/AGENT_DELIVERY.md` defines completion as the live
connected application with explicit process lifetime and resume evidence;
the strict existing `/api/service` JSON contract remains unchanged. Staging and
branch previews rewrite host documentation links to their own service origin.
Live creation/write availability is separate at `/api/readiness`, advertised in
the navigation descriptor and HTTP Link headers. The read-only preflight fails
closed when service state is unavailable and reserves no account, page or quota.
MCP discovery identifies its canonical origin; optional public
`SERVICE_ENVIRONMENT` and `SERVICE_SOURCE_COMMIT` values label the deployment
without guessing which custom hosts are production. An absent source checkpoint
is reported as null; core release and runtime identity remain explicit.

`scripts/onboarding.mjs` generates `llms-full.txt` from maintained guides and
packages the explicitly enumerated tutorial source files into a download.
Generated agent credentials, signers, device stores, epoch keys and build output must never
enter that archive. Tutorial HTML is available inside the download, not as an
executable document on the service origin. `npm run test:onboarding` runs in the
normal Node test gate; public Worker tests follow the discovery links anonymously.

The tutorial is an application consumer of public packages. It does not enter the
SDK, host or runtime import graph. Validate it with an exact Chronolog archive
when changing application APIs. [The cold-start acceptance test](AGENT_ONBOARDING_TEST.md)
measures the full domain-only journey separately from automated route/link tests.

`test:first-app` downloads the starter workspace from its own isolated host,
installs only public archives in a temporary consumer, and drives it as documented:
`tendril workspace init` for the owner email, two notes pages from one agent
(`page:new`, `init` and `build` with exact retries), one optional `tendril agent run`,
signed publication through the attach socket before claim, one owner sign-in that
claims the agent and every page it created and whose browser the agent admits,
attached CLI commands, admission of additional devices,
browser/agent convergence through the page's log service, local saving while the agent
program is stopped with convergence after it restarts, a second page in another tab,
a page initialized while the program runs, a clean SIGTERM exit, uncertain-operation
retry after reload and the account-linked `register_agent` route. It records
source/archive identities and results in `.results/first-app.json`, with desktop and
narrow-viewport homepage and connected screenshots of each page.
The photo flow transports actual encrypted session content
and signals to an authorized native test participant. It uses an injected
deterministic provider, verifies analysis makes no domain write, then commits only
the person's edited observation and reopens it. It does not call a live AI service.
Helper tests also cover stale reads, cancellation, uncertain operation states,
failed preparation, fixed reviewed values and exact original-operation retry. The
`Agent onboarding` workflow runs it with a pinned Chronolog source commit and
the repository's Playwright container. It needs no production credentials.

For a local release candidate, commit a clean checkpoint, run
`npm run build:artifacts` and `npm run release:artifacts`, then pass
`--first-app-archive /absolute/tendriller-first-app-VERSION.tgz` to `test:first-app`.
That mode verifies and installs the packages carried by the kit; the release
workflow requires it before publication.

The separate `test:first-app:feedback` gate uses that same package composition
with private fixture clock controls in the downloaded page Worker and a private
qualification page module written over `pages/notes/agent.mjs`; the agent program
opens it like any page and it answers evidence requests on a private socket
(`scripts/first-app-peer.mjs`). It exercises attached signed publication while an independent
event consumer and browser stay active, exact and stale publication retries, the
2000 ms signal-freshness boundary over the real connection, and enrollment while
direct, attached and forwarding consumers hold work. Recovery checks require
verified evidence and deliberate rescans with durable handled-work receipts.
The fixture controls do not enter shipped source or packages. This gate records
its own limits and evidence by default in
`.results/first-app-feedback/first-app-feedback.json`, with screenshots in that
separate directory, and gates
publication alongside the unmodified-kit and native/browser checks.
For a local offline run, set `FIRST_APP_NPM_CACHE` to an existing npm download
cache and `npm_config_offline=true`; the application install is still isolated,
artifact hashes are verified, and missing cached packages fail the run. `--session-archive` remains available
for deliberate alternate-source qualification, without claiming that it
is the released first-app composition. Use Playwright's installed Chromium,
or set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to an existing Chromium executable.
If the environment cannot start
a browser, `--native-only` runs setup, durable commands/reopen, bundling and signed
publication, and explicitly records a **partial** result with browser checks
omitted. Browsers and the agent program sync through the page's log service (the report
records `transport.sync` as `page log service` with the host's request counters), and no
page depends on a peer link. `--transport relay` makes `RTCPeerConnection` unavailable in
both browsers, and the same journey must still pass; the Public service workflow runs
it as "Qualify automatic relay fallback when RTC is unavailable". Both modes use a
synthetic local owner session. They do not qualify live OAuth, Internet NAT
traversal, physical mobile execution or unaided agent usability. A
`--native-only` run does not qualify browser behavior.

There is one first-app kit and no separate SQL kit or SQL-native engine. The `Agent
onboarding` workflow (job `sql-starter`) installs the pinned Chronolog session from the
retained artifact graph, runs `test:first-app -- --first-app-archive` on the universal kit
(zero native build; the session loads SQLite-CAS lazily) and then drives the signed SQL
tutorial UI in Chromium (`test/e2e/sql-tutorial.spec.ts`): the signed inventory page, the
agent's admission and SQL grant, a transfer made in the browser and read by the native
participant and the reverse, an exact retry after reload, and a reopened native SQLite-CAS
device that reproduces the state and receipts. `test:first-app -- --profile sql` qualifies the
inventory page in the browser against the same kit; `--native-only`,
`--native-workspace` and the feedback and network gates use the events profile.


## Keep guidance synchronized

`contract/onboarding.mjs` owns the public navigation and lifecycle descriptor.
The host, account-linked MCP guide catalog and packaged CLI consume that same
public module (`@tendriller/core/onboarding`). Edit the maintained Markdown guides
for procedures; MCP reads those deployed assets rather than a copied manual.
`scripts/onboarding.mjs` builds the combined text from those documents, and the
plugin builder packages the maintained skill directly.

When changing the lifecycle or supported setup routes, update its primary guide,
agent entry/index and the plugin skill together. `npm run test:onboarding` checks
the guide catalog, shipped documents, entry-point links, skill routes and combined
text. The server tests exercise unauthenticated MCP discovery, all guide topics,
staging URL rewriting and an empty account's next action. CLI tests compare its
embedded navigation with the shared descriptor. Rebuild before these checks.

Contrib should link to the target service's current guides for setup; keep pinned
source links in qualification reports as evidence for their recorded runs. After
changing contrib's reading index, run its generator and normal checks rather than
editing generated `agent.md` or `llms.txt` alone. Run the MCP-only cold-start
scenario in [Agent onboarding](AGENT_ONBOARDING_TEST.md) for actual agent behavior;
link and consistency checks do not prove that an unfamiliar agent can finish.

Agent registration retains one credential, one signing key and one wrap key per workspace across retries; the agent's pages are granted automatically and an owner grants existing pages.
The page's creator (its owner's first device, or an agent that manages it) creates the page log;
every later signed-in device joins with the host's join attestation and takes the role the log's
authority gives it (a page that requires approval holds it until an admitter approves), and an
online member seals the page keys to its wrap key. Admission never pauses or selects
application operations.
The agent program receives setup notifications for every page over one hub connection without idle polling;
individual requests expire after ten minutes. Its lifetime is independent of the
optional MCP adapter. Closing or restarting it does not erase uncertain work. Public SDK/endpoint and tutorial helper tests cover their named
boundaries. The exact packed first-app/browser run, selected-host MCP run and
unaided cold-start exercise are separate evidence; source changes do not deploy
the features or complete those qualifications.

## Live MCP reviewer qualification

`npm run test:plugin:live -- --access /private/account.json --config
server/wrangler.staging.jsonc --output /private/evidence` creates an isolated
synthetic app and records a real Codex MCP client's tool-level acceptance run.
Build and prepare release artifacts from the exact clean deployed checkpoint
first; install the qualified Codex CLI and Playwright Chromium. Anonymous
preflight requires the deployed source, release, runtime and composition to
match those artifacts. It checks the current pinned session's actual bytes.
The CI workflow checks source/readiness before package acquisition and complete
composition before reviewer credential renewal. Paused staging or production
stops qualification; the fixture never changes service mode.
No model turns or OpenAI model credentials are used. The test verifies prepared
publication before claim, real OAuth/PKCE, reads, a write, retry, retained events,
rejections and reload, then deletes only its own fixture. It leaves the stable
reviewer sample untouched. It does not establish ChatGPT web or model behavior.
`npm run test:plugin:local` runs the same qualifier in about a minute against a local
Worker built from this clean checkout (no account or deployment access; see
`plugin/REVIEW.md`). Run it after changing the product, the review fixture or the
qualifier, because a stale step otherwise shows only on the deployment.

The [qualification workflow](../.github/workflows/plugin-qualification.yml)
gates production promotion on staging, verifies production after successful
main deployments, and runs weekly on both environments.
Private account records live in each environment's `TENDRILLER_REVIEW_ACCESS_JSON`
secret; the same account is renewed automatically. Reports, screenshots and video
use an explicit artifact allowlist; private fixture credentials stay outside it.
See [review preparation](../plugin/REVIEW.md) for static
reviewer login, credential renewal/revocation and persistent sample operation.

The live MCP qualifier accepts `--artifact-root /absolute/clean/deployed-checkout`
when running a diagnostic-tool revision against a separately restored CI graph.
The flag selects only package/composition artifacts. Fixture consumer sources always
come from the tool's own clean checkout (`consumerRoot`), so an older artifact root
need not contain the new review helper. Evidence separately records `consumerSource`
(commit/tree/dirty) and hashes of the exact copied fixture sources, alongside the
deployment's package provenance; a mixed diagnostic run is not a new release-graph
qualification. Normal CI defaults both roots to its selected source checkpoint.
The artifact checkout must remain clean and its manifest, composition and archives must
match the actual deployment; the option does not bypass provenance or readiness.
Claim/review failure evidence identifies a fixed step, normalized response routes
and status codes, fixed UI markers and process state. It omits URLs, browser/child
error text, console text, tokens and bodies. Provider enrollment retains a 25-second deadline after approval-driven startup,
uses at most one ordinary read per second and backs off on 429; owner consent is
submitted once. The native app/publication is independent of optional MCP
connectivity; setup notifications start only the exactly approved component.

## Isolated end-to-end ports

The maintained local browser suite defaults to port 8790. For concurrent local
fixtures, set `TENDRILLER_E2E_PORT` to an unused port, for example
`TENDRILLER_E2E_PORT=18891 node node_modules/@playwright/test/cli.js test --config test/e2e/playwright.config.ts`.
The Worker, readiness check, page origins and claim redirects use that same port.
Do not reuse or stop another session's fixture to make a test pass. Full Chrome
installability tests keep their temporary data inside the selected scratch directory;
on Linux a short directory-descriptor alias avoids Unix socket path limits.

## Incremental checks

`npm run check` reuses work only where the reused result is provably the one a fresh run would give.

**Test files.** The Node suites (`test:ci`, `test:contract`, `test:collaboration`, `test:runtime-unit`, `test:tools`) run through `scripts/test-cache/run.mjs`, with the flags and files they had before (`scripts/test-cache/suites.mjs`). Each test file's process, every worker thread and every Node process it starts load `scripts/test-cache/tracer.mjs` (through `NODE_OPTIONS`), which records what the test actually depended on: every module it loaded (a `module.registerHooks` hook), every file it read, directory it listed and path it probed through `fs` and `fs/promises`, every glob it expanded, and, for esbuild (whose service binary reads files itself), each build's metafile inputs plus the package.json, tsconfig.json and sibling listings that decided resolution. A passing file is stored in `.cache/test-results/` under a key of the Node version, OS, both lockfiles, the suite's runner flags and working directory, the tracer version and the values of an allowlist of environment variables (`ENV_EXACT` and `ENV_PREFIXES` in `scripts/test-cache/store.mjs`: `TENDRIL*`, `CHRONOLOG*`, `E2E_*`, `FIRST_APP_*`, `PLAYWRIGHT_*`, `LC_*`, `VITEST*`, `CI`, `TZ`, `LANG`, `NODE_ENV` and a few more; add a name there when a test starts to read one). A later run reuses the pass only when the key is equal and every recorded input hashes as it did; otherwise the file runs.

A file always runs, and is never stored, when:

- it failed, crashed, or had no passing test (only passes are stored; a skip is no evidence);
- it is denylisted by path (`chaos`, `browser`, `e2e`, `perf`, `bench`) or opts out with a `// test-cache: never` line, which a test should carry when its outcome depends on the clock (dates, expiry) or anything else the tracer cannot see;
- it, or a process it started, connected or sent beyond loopback or resolved a non-loopback name, watched the file system, ran a shell or any program the tracer cannot follow (`git`, `npm` lifecycle scripts, workerd, Playwright browsers; only Node children and the esbuild service are followed), started an esbuild build that failed or watched, or wrote inside the repository outside its temporary directory;
- a file it read changed while it ran, or the stored pass is older than seven days (`TENDRILLER_TEST_CACHE_MAX_AGE_DAYS`).

The Worker suite (`test:server`, workerd) and `test:consumer` (npm installs) always run. Build outputs stamp the source commit and tree: when hashing a test's inputs, those two IDs are replaced by a placeholder, so a commit that changes only, say, documentation does not invalidate every test that loads `@tendriller/core`; a test whose outcome depends on the stamped value itself has to compare it with git, an untraced child, so it is never cached. File modification times, sizes reported by `stat` and other environment variables are not inputs.

**Evidence.** A reused result is evidence only because its recorded inputs are byte-identical now; it is never a skip. Every run prints, per file, `ran` or `reused from <commit> (inputs <digest>)`, and CI's step summary lists every unit. A file that was neither run nor validly reused fails the run, as does an empty suite. `TENDRILLER_TEST_CACHE=0` runs every file exactly as `node --test` would (no tracer, no reuse); `TENDRILLER_TEST_CACHE_FULL=1` runs every file and reports any whose cached pass would have differed (a failure it would have hidden is an error; different input sets are warnings); `TENDRILLER_TEST_CACHE_DIR` moves the store.

**Builds.** `scripts/lib/build-cache.mjs` keys each esbuild build in `build.mjs`, `package-engine.mjs` and `build-tools.mjs` on its options (absolute paths made repository-relative, each plugin replaced by the key its caller declares for the state it closes over) and validates the same kind of recorded inputs, including the build script itself; a hit writes back the exact stored bytes and modes. Builds whose plugins declare no key always run. The engine Worker embeds the commit, so it is reused only within one commit. `npm run typecheck` (`scripts/typecheck.mjs`) is incremental, with its `.tsbuildinfo` files in `.cache/tsc/`. `TENDRILLER_BUILD_CACHE=0` turns both off.

**CI.** The Public service workflow runs `check:build` once on Node 24 (`build`), packs its output (`scripts/build-output.mjs`), and assigns every test unit (test files, plus the Worker suite in two vitest shards) to four shards by measured duration (`run.mjs --plan`; deterministic for the plan's inputs). The shards run their units with the store the plan was made with; `check` then requires every unit at the commit, recomputed from the suites, to appear in exactly one shard report as run-and-passed or validly reused, merges the shards' new passes into the store and saves it. Branches read main's newest store. The artifact job packages the build job's output; on main the build audit rebuilds from scratch with every cache off and fails on any byte that differs from the cached build, and publication requires it. A weekly scheduled run, and a manual run with `full`, ignores the test cache and reports every divergence.

## Temporary directories

Tests, scripts, benches and fixtures make temporary directories one way: owned by their process,
named for it (`<prefix><pid>-XXXXXX`) and removed however it ends. `ownedTempDir(prefix)` from
`scripts/lib/owned-temp-dir.mjs` goes on exit, on an uncaught error and on SIGINT, SIGTERM or
SIGHUP; a process killed outright (SIGKILL, an OOM kill, a crashed parent) cannot clean up, so the
next one to ask for the same prefix sweeps the directories of processes that are gone. A test uses
`tempDir(t, prefix)` from `scripts/test/helpers/temp-dir.mjs`, built on it, which also removes the
directory when the test ends (the helper re-exports `ownedTempDir` for a suite's `before`/`after`).
`ownedTempDir(prefix, { keep: true })` is for a run someone wants to inspect (`--keep`): it is named
for no process and lands outside any run's private `TMPDIR`. `npm run check:boundaries`
(`scripts/lib/temp-dir-guard.mjs`) fails on a raw `mkdtemp(join(tmpdir(), …))` outside shipped code.

Every test, e2e and bench entry point (`npm test`, `test:ci` and the other suites of
`scripts/test-cache/run.mjs`, the `test:*` and `bench*` scripts, `tools/`'s tests) runs under
`scripts/private-tmp.mjs`, which points `TMPDIR` (`TMP`, `TEMP`) at a `tendriller-run-<pid>-XXXXXX`
directory owned the same way, so what Miniflare, Chrome, workerd or a killed test leave there goes
with the run. With `--strict` (the Node suites) anything left there also fails the run, naming each
entry. Caches meant to outlive a run stay outside it: `NODE_COMPILE_CACHE` (turned on for every
process of the run) and Playwright's transform cache point into the system's temporary directory
(`OUTER_TMPDIR`), and `.cache/` lives in the checkout. Test workspaces copy the starter's templates without the desktop's
content packs (`tools/cli/test/support/starter-templates.mjs`): they are about 60 MB.
