# End-to-end performance benchmark

`npm run bench` measures what a user waits for on a published starter page: cold
and warm page load to first live data, two-browser convergence, a fresh device
opening a page with existing data, and (optionally) an agent-program peer. It
runs entirely on loopback: the unchanged packed engine under Miniflare, the
first-app starter downloaded from that host, and Playwright's Chromium.

```sh
npm run build                 # the harness measures the built dist/ + server/public
npm run bench                 # all scenarios, 5 runs, 10 ops
npm run bench -- --runs 10 --scenarios cold,warm
npm run bench -- --throttle   # 4x CPU + 150 ms injected RTT
npm run bench -- --scenarios cold --cpu-profile   # plus DevTools CPU profiles of page + session Worker
npm run bench:compare -- before.json after.json   # medians, change and Mann-Whitney p per metric
```

| Flag | Meaning |
|---|---|
| `--runs N` | repetitions per load scenario (default 5) |
| `--ops N` | operations per convergence scenario (default 10) |
| `--scenarios LIST` | `cold,warm,converge,fresh-large,private,large,navigation,agent,cold-agent,solo-join` (default all but `large`) |
| `--items N` / `--small-items N` | existing notes on the large (200) / small (10) page |
| `--rate-limit N` | raise the host's rate-limit bindings to at least N per minute (default 100000; `0` keeps production values such as PAGE_RATE 600/min) |
| `--shape email` | seed the small page like a mail dashboard: every other note a 5-16 KB body (use with `--small-items 80`) |
| `--throttle` | 4x CPU slowdown (CDP, measured page) + 150 ms RTT injected at the host |
| `--cpu N`, `--latency MS` | override either throttle component |
| `--bandwidth KBPS` | a slow line at the HTTP/2 front, shared by all traffic; `--latency` is then applied on it |
| `--root DIR` | measure another checkout's build (see "Stable baselines") |
| `--port N` | loopback HTTPS port (default 8795) |
| `--out FILE` | result path (default `test-results/bench/<timestamp>.json`) |
| `--cpu-profile` | save `.cpuprofile` files (page and every Worker, from worker start) of the first `cold` and `fresh-large` run and the last `cold-agent` run next to the result JSON and print their top self-time functions; profiling slows those runs |
| `--large-runs N` | cold visits per `large` variant (desktop, phone; default `--runs`) |
| `--large-ops`, `--large-notes`, `--large-deletes`, `--large-records`, `--large-state-bytes`, `--large-seed` | the large page's fixture (see "Large page") |
| `--large-phone-cpu N` | CPU slowdown of the `large-phone` variant (default 4) |
| `--skip-cold-object` | skip the large page's cold page-object visit (it restarts the local host) |
| `--headed`, `--keep` | show Chromium; keep the temporary world directory |

Every load also records the document's source (`documentFromServiceWorker`) and first contentful
paint.

Results are written as JSON to `test-results/bench/` (gitignored) after every
scenario, so a failing scenario is recorded (`scenarios.<name>.error`, `failures`)
without losing the others. Convergence observes unique note titles independently of card metadata; missing local or remote rendering fails after a bounded wait. Any failed scenario makes the benchmark and budget gate exit unsuccessfully, including scenarios without timing budgets and load/readiness timeouts. The console report has the metric table, boot phases,
the representative cold and warm waterfalls, and the busiest host endpoints.
`requestSteps` counts the most requests that ran one after the other, each begun once the one
before had ended: the round trips a slow connection adds. Like requests, bytes and the work counters
it can be compared between machines, times cannot.
`environment.loadAverageAtStart/AtEnd` record machine load; the run warns when
the load average exceeds half the CPU count, because then absolute numbers are
not comparable with a quiet run.

## What happens

1. **World setup** (`workspace.mjs`, ~20 s): untar the engine archive (a snapshot), start
   `startPackedHost` (`scripts/first-app-fixture.mjs`) with persistent temp storage,
   download `/downloads/tendriller-first-app.tgz` from that host, `npm install` the
   dist SDK/tools archives plus the Chronolog session/pack archives that match
   `node_modules/@chronolog/*` (from `test/artifacts/` or `dist/`), register one
   workspace agent, and create/`init --browser-first`/`deploy` two notes pages,
   `small` (10 notes) and `large` (200 notes). This is the same path as
   `scripts/test-first-app.mjs` with explicit archives. `npm install` uses
   `--prefer-offline` (set `BENCH_NPM_CACHE` to pin a cache); the starter's only
   registry dependency must already be cached for a fully offline run.
2. **Owner browser**: the first browser creates each page's data, seeds the notes
   through `window.tendril.application.backend.submit`, and stays online for the
   whole run as the member that admits every new device.
3. **Scenarios**
   - `cold`: a new browser context (fresh profile = new device) opens the small
     page. Includes host attestation and automatic admission by the online owner.
   - `warm`: one admitted profile reloads the small page N times (IndexedDB and
     HTTP cache populated).
   - `private` and `private-warm`: the small page published as a private page (`page publish
     --publication encrypted`), whose app is in the page's log, sealed; the host has only the frame that
     opens it. `private` is `cold` on it and `private-warm` is `warm`: same notes, and the
     owner's tab is the one other member online, so the difference is what the sealed app costs
     a visit. `private.configuration`, `private.owner`, `private.access`, `private.release` and
     `private.mounted` say when the frame reached each step (`tendriller.private.*` marks): from
     `release` on it has the release's record, at `mounted` the app runs.
   - `cold-agent` (runs last): the agent program is started and admitted, then the owner
     browser closes, so a new owner-account device must be admitted by the agent alone. Each
     run records when the agent reported the device admitted (`agentReportsAdmitted`, from its
     timestamped stdout), the browser's attestation request, the snapshot fetch status and the
     agent's host requests in between (`agentActivity`).
   - `solo-join` (after `cold-agent`, last): the owner browser closes and the agent program
     stops, so nobody else is online. A new owner-account device opens the small page, admits
     itself with the host's sign-in attestation and must author at once; each load ends at
     `canAuthor` (30 s at most: a wait on a peer has none to end it, and the scenario fails).
     `logRequestsUntilWritable` counts its page-log requests (`/_tendril/log/*`, sockets
     excluded) until then, `pullsUntilOpened` the `pullAfter` requests it sent before its log was
     open (the join's own; a pull that something else starts meanwhile is one round trip more to
     wait for). Both are pinned in `pinnedCounts` (always enforced); its `canAuthor` time is
     budgeted and warns.
   - `private-alone` (with `private`, at the very end): the same with the private page. A new
     owner-account device finds nobody else online and must show the notes and be able to write
     (60 s at most, else the scenario fails).
   - `navigation`: open a real note card and close its sheet repeatedly, recording `openMs`, `closeMs`, and document requests. Every sample requires the same document, restored URL, and preserved unsent draft; any document request fails the scenario.
   - `converge`: the owner tab authors a note through the real form; times until
     its own list shows it (`localMs`) and until the warm profile renders it
     (`remoteMs`). Both clocks are the same machine's `Date.now()`.
   - `checkpoints` (before `cold`): waits, bounded, until the owner tab's
     `log.checkpointStatus` shows a checkpoint within one cadence step (`PAGE_CHECKPOINTS`,
     `session/log-page-checkpoints.ts`) of each seeded page's final facts (the 10-note pages get
     theirs once they were quiet for 15 s), and records in
     `result.checkpoints` what each seeded page's publications cost the service: accepted
     `publishCheckpoint` requests, those plus the page's `putContent` requests (the bundle parts),
     and the bytes uploaded, in total and per publication (host log items carry their `page`).
     No checkpoint in time fails the run: a new device would replay the page from its genesis.
   - `fresh-large`: like `cold`, on the 200-note page; done when all notes render. It starts
     from the owner's checkpoint and folds only the facts after it.
   - `large` (opt-in, see "Large page"): a long-lived page, cold on desktop and phone, warm
     reopens, and one visit on a cold page object.
   - `agent`: starts `tendril agent run` (admitted by the owner browser), then
     `tendril --page small data run putNote …`; reports CLI time
     and time until the warm browser renders the note.

## Large page

`--scenarios large` adds a third page, `bulk`, seeded by `large-page.mjs` so it looks like a
long-lived page (defaults: 5,000 operations; 3,000 notes, 1,950 edits and 50 deletes, ~5 MiB of
note text alive at the end). Note sizes are log-uniform, capped at the notes app's 2,000-character
`putNote` limit (most notes sit at the cap at the default density); `--large-records` adds records
of at most that size only, since the app refuses longer text. Plan and text are
deterministic per `--large-seed`. The owner tab submits `putNote`/`deleteNote` through
`window.tendril.application.backend.submit` in batches of 16; any rejection fails the setup.

`result.setup.bulk` records the seeding time (`opsMs`, `msPerOp`). `node scripts/bench/large-page.mjs [--dry-run] [--keep] [--ops N ...]`
seeds the same page in a world of its own (`--dry-run` prints the plan only).

Then, for `large` (desktop, `--cpu`) and `large-phone` (390x844, `--large-phone-cpu`, default 4x),
`--large-runs` fresh profiles each make a cold first visit; afterwards the tab closes and the same
profile reopens the page in a new tab (`large-warm`, `large-phone-warm`). Besides the load metrics:

| Metric | Source |
|---|---|
| `dataRendered` | all notes rendered (the first data a user sees of this page) |
| `historyCurrent` | first page log status after a completed sync with no unsettled writes (`lastSyncAtMs` set, `pendingOperations` 0), watched through `window.tendril.application.backend.onStatus` |
| `backgroundMs` | from `dataRendered` until history is current |
| `backgroundRequests`, `backgroundBytes` | page and worker requests (Playwright) started in that window, and their header+body bytes |
| `backgroundSpanMs` (+ per-run `backgroundSpans`) | `tendril.perf()` history spans (sync, merges, replay) started in that window |
| `releaseSaved` | the page's Service Worker activated (the release is saved), before the warm reopen |

`large-cold-object` (skip with `--skip-cold-object`): Miniflare cannot evict a single Durable
Object, so every tab on the page is closed and the whole local host is restarted on its persisted
storage, making every Worker isolate and Durable Object cold (a superset of an idle page object).
The last desktop profile then reopens the page: `firstRequest` / `firstRequests` are its first
network requests to the page origin (path, status, TTFB, `Server-Timing`), `firstHostItems` the
host's first logged requests after the restart. The owner tab comes back afterwards, so `agent`
still finds a member online (the agent program also opens `bulk` and replays its history).

The perf gate budgets `large`, `large-warm`, `large-phone` and `large-phone-warm`, pinned to
their fixture (`options.large`); see `gate.mjs`. A result without them fails the gate (a skipped
scenario gives no evidence), so the release gate runs them: `--scenarios cold,warm,private,fresh-large,cold-agent,solo-join,large
--large-runs 1 --large-ops 2000 --large-state-bytes 2097152 --skip-cold-object`. Before its first
visit the large page waits, as the small and large ones do, until its writes are final and the
owner's checkpoint covers them within one cadence step. The owner then publishes a checkpoint of
all of them (`publishAtTip`), so no run's new device has a tail to fold while it opens.

The gate also enforces `pinnedCounters` (ceilings no baseline rewrite changes: a warm reload of
the unchanged small page runs no reducer and refolds nothing, and a fresh device's reducer calls
and signature checks per kind stay within the checkpoint tail) and `checkpoints` (publications
per seeded page, requests and bytes per publication), and `pinnedCounts` (load metrics no
rewrite changes: `solo-join`'s page-log requests until a lone new device authors).

The large-page and solo-join baseline is [Public service run 49483263345](https://github.com/werg/tendriller/actions/runs/49483263345/job/152333711344)
at `a01e56ba`. Its hard budget gate passed. Desktop and 4x CPU phone each ran
one cold and one warm visit to the same 2,000-operation, 2 MiB page. Their
`dataRendered` times were 6.19 s and 1.71 s on desktop, and 6.84 s and 2.42 s on
phone. Each time ceiling uses the greater of 120% of the observed median and
the median plus 1 s. The five solo joins reached `canAuthor` at a 2.87 s median
and 3.26 s p90. The solo time ceiling uses twice p90, and the pinned request
ceiling is 20, four above the 16 calls seen in every sample. General counter
and memory ceilings use the existing worst-run formulas in `gate.mjs`.


## Load metrics (ms since navigation start)

From Navigation Timing: `ttfb` (responseStart), `htmlDone`, `domContentLoaded`,
`load`. From an init script (`browser.mjs`):

| Milestone | Meaning |
|---|---|
| `runtimeDefined` | the host-injected runtime script defined `window.tendril` |
| `applicationReady` | `window.tendril` emitted `application_ready` (page installed its session backend, i.e. the session worker is attached) |
| `sessionStatus` | `#connection-status` first shows a session status |
| `canAuthor` | `#submit` enabled: device admitted, keys available |
| `tendrilReady` | the page called `window.tendril.ready()` (live view's first snapshot) |
| `usable` | expected records rendered and authoring enabled; the default load completion milestone |
| `firstItem` / `dataRendered` | first / all expected `#notes li` rendered. Retained or provisional data can render before background verification completes. |

The warm scenario waits for a verified current view before each measured reload.
Chronolog still replays original signed operations on reopen. Three settled
reloads of the default ten-note page each recorded 264 `vm.bridge.view` calls
during boot, including control and history replay. The 350-call warm budget
covers that work while continuing to detect an extra replay pass.

Counters: `requests` (Playwright, page **and worker** requests started before
`dataRendered`), `transferBytes` (Resource Timing, page only: reported, not
gated), `requestBytes` (Playwright response header+body sizes, page and workers), `hostRequests` / `hostWebSockets` (everything the
host received in the window, from any client, including the owner tab admitting
this device), `idleGapMs` (time before `dataRendered` with no recorded request in
flight: CPU work, timers or serial dependencies).

### Boot phases (`tendril.perf()`)

The session code records a boot and admission timeline (`@tendriller/core/timeline`):
page-side owner phases, every session-Worker phase (forwarded to the tab and replayed
onto its Performance timeline), admission and participation steps. Each run stores
`window.tendril.perf()`; `scenarios.<name>.phases` summarizes, across runs, `at <mark>`
(ms since navigation start) and `span <name>` (duration). For `cold` and `fresh-large`
the admitting owner tab's entries during the load are rebased onto the new device's
clock (`ownerEntries`, and `owner …` phases), so one table shows both sides of an
admission: attest, owner admit and control sync, the new device's control sync.
The same marks are visible in the DevTools Performance panel (Timings track) as
`tendril:*` marks and measures.

| Phase | Meaning |
|---|---|
| `owner:worker-ready` | page spawned the session Worker until it answered `ready` (script load, session open) |
| `worker:quickjs-compile`, `worker:device-open`, `worker:genesis`, `worker:session-create`, `worker:merge-genesis-facts` | Worker boot steps (starter `page-worker.mjs`); `worker:genesis-opened` says whether genesis came from the host, cache or was created |
| `admission:refresh` | an admission pass was requested (`detail.scopes`) |
| `admission:attest`, `admission:control-sync` (`:export`, `:index`, `:cas-filter`, `:request`, `:merge`) | host attestation and public-control sync, with upload/download counts in `detail` |
| `admission:phase:<phase>`, `admission:can-write` | first time this device reached an admission phase |

### Comparing runs

`npm run bench:compare -- A.json B.json` prints, per scenario and metric (load
metrics, boot phases, convergence samples), both medians, the relative change and
a two-sided Mann-Whitney U p-value over the raw runs (exact for small samples).
Only significant changes and headline metrics are listed unless `--all`; `--json`
prints everything. With five runs per side the smallest attainable p is 0.008, so
use `--runs 5` or more for decisions, and interleave A/B runs when the machine is
shared (e.g. A, B, A, B into four files).

Each scenario stores every run plus a representative run (median
`dataRendered`) with its full waterfall: start, duration, TTFB, type (`*` =
worker), status, bytes, whether Resource Timing saw a cache hit, and the
`Server-Timing` header. If the page exposes `window.tendril.perf()` its output is
stored per run.

## Host-side request log

`host.mjs` wraps the first-app WebSocket forwarding Worker with a bench front
Worker that records each request (normalized route, status, time to response
headers, `Server-Timing`, `Content-Length`). `GET /__bench/requests?since=SEQ`
returns the log; the report aggregates it per endpoint for setup and scenarios.
Times are workerd `Date.now()` around the packed host's `fetch`, so they are
time-to-headers inside the isolate, without body streaming.

## Throttling

`--throttle` is an approximation: `Emulation.setCPUThrottlingRate` slows the
measured page's main thread only (workers are not CPU throttled), and the front
Worker delays every HTTP request by the RTT and every WebSocket message by half
of it, for all clients. TCP/TLS handshakes and bandwidth are not modeled.
CDP network emulation is not used because it does not cover the session's
SharedWorker/Worker traffic.

## Stable baselines

The engine is snapshotted at setup, but `server/public` (runtime script, starter
archive) is served live from the measured checkout. If another process rebuilds
it during a run the report sets `environment.buildChangedDuringRun`. For a stable
baseline, measure a private build:

```sh
git worktree add --detach /tmp/tendriller-baseline HEAD
cd /tmp/tendriller-baseline && ln -s /path/to/tendriller/node_modules node_modules
mkdir -p dist && cp /path/to/tendriller/dist/tendriller-tools-*.tgz /path/to/tendriller/dist/tools-*.json dist/
npm run build
cd /path/to/tendriller && npm run bench -- --root /tmp/tendriller-baseline
```

## Home and team roster scale

`npm run bench:home-scale` (`scripts/bench/home-scale.mjs`) measures what one membership change,
a page open and a trusted contact's listing cost as members, pages and guarded Homes grow tenfold:
Home publishing a change of its list, a page following it, building Home's roster, a warm page
open's host requests, a contact's status, and under workerd
(`server/test/bench/home-scale.bench.ts`) a team member leaving a team whose roster many pages
follow and the host's central keyring delivering page keys. Every budget is a deterministic
counter (Durable Object requests, D1 statements, host calls, bytes, signature checks, lockboxes)
or its ratio between N and 10N; wall time is gated only under generous bounds.

The `roster:100x100:fail30` scenario loses 30% of the pushes: every page must still reach the
cut through Home's object alarm within two counted rounds. `--wide` adds 1,000 members x 200 pages
with 10% of pushes lost (minutes of setup; not in CI).

```sh
npm run bench:home-scale -- --assert            # every scenario, budgets enforced
npm run bench:home-scale -- --no-server --quick # session side only, small scales
(cd server && BENCH_SCENARIOS=roster:1000x200 npx vitest run --config vitest.bench.config.ts)  # one server scenario
```

## Limits

- Loopback only: real-world RTTs dominate far more than here; use `--throttle`.
- All browsers and the host share one machine; background load skews results
  (the report records the node, Chromium and git state and the load average).
- Every `cold`/`fresh-large` run admits another device, so membership grows by
  one per run.
- Match the release gate's five runs and scenario order when comparing counter
  budgets. The settled `warm` reloads reuse the small page after `cold` has
  admitted five devices. `cold-agent` also reuses that page before admitting
  five more devices. A single trial measures a smaller membership history.
- Synthetic owner session with an explicit separate-page access choice before measurement; no OAuth provider or first-run Home setup latency.

## Against the live release

The `load-comparison` job (`.github/workflows/load-comparison.yml`) says whether a commit opens
pages slower than the release production runs. Absolute times are no use for that: medians of one
build vary by 1.8 times between GitHub's runners. So both builds are measured on one runner:

```sh
node scripts/bench/live-release.mjs commit            # what https://tendriller.dev runs
git worktree add ../live <commit>                     # plus that checkout's external artifacts
node scripts/bench/live-release.mjs fetch ../live     # its published packages, nothing built
node scripts/bench/paired.mjs --live ../live --out .results/load-comparison -- --scenarios cold,warm,fresh-large
node scripts/bench/compare.mjs --gate \
  .results/load-comparison/live-1.json,.results/load-comparison/live-2.json \
  .results/load-comparison/candidate-1.json,.results/load-comparison/candidate-2.json
```

`paired.mjs` runs this checkout's `run.mjs` twice at once, one per build, each with its own host.
The two take turns visit by visit (`turns.mjs`, A B B A), so only one measures at a time and drift
falls on both. `compare.mjs --gate` pairs the visits and is red when `dataRendered`, `usable`,
`canAuthor`, `requests` or `requestBytes` is worse by more than 5% and the 99%
interval of the paired change is above zero, or when the candidate fails a scenario the live release
runs. A scenario the live release cannot run is reported. `gh workflow run load-comparison.yml -f
self=true` compares the live release with itself, which shows the noise. No deployment waits.

What the noise allows, comparing the live release with itself (2026-12-23, GitHub's 4-core runners;
half the 99% interval):

| scenario | pairs | times | a slowdown of 5% |
| --- | ---: | --- | --- |
| `private`, `private-warm` | 60 | ±1.5 to ±3% | is seen |
| `cold`, `fresh-large` | 50 | ±3 to ±4% | is seen |
| `warm` | 50 | `usable`, `canAuthor` ±4 to ±6%; `dataRendered` (about 150 ms) ±10% | mostly not: about 10% |
| `large`, `large-phone` | 20 | ±4 to ±8% | marginal: about 8% |
| `large-warm`, `large-phone-warm` | 20 | ±11 to ±15% | not seen: about 15% |

The `slow-line` job adds `--latency 150 --bandwidth 1600` (150 ms of round trip, 1.6 Mbit/s each
way, one line for everything the browser does; `h2-front.mjs`). There the number of requests and
bytes decides the times. It models no TCP slow start, connection setup or loss.

A noisier runner doubles these; the table of each run states the noise it had. Requests and bytes
repeat to within 1%, except the request bytes of some reloads (±2 to ±10%). The jobs take about 16
(private), 19 (public) and 26 to 31 minutes (large).

## Compare pinned page builds

Run `npm run build`, then `node scripts/bench/page-sdk.mjs` from the repository
root. Use `--runs 1` for a smoke check. The script uses the browser sources
and Worker from the public Notes template with a fixed configuration. It
does not execute the template's custom hooks or contact a page service.

Both compilers use the pinned esbuild-wasm. The v2 compiler bundles the
prepared dependency graph on each invocation. The v3 compiler uses a shared
SDK tree and compiles only the page and Worker modules. The harness records
input collection and SDK preparation separately, alternates the build order
and discards one warmup per compiler. After each build it checks that the
compiler reproduced its own output tree. Output sizes include all emitted
assets, including the SDK for v3.

One local comparison on Node 24.22.3 produced these results across five
timed runs per compiler.

| Compiler | Preparation | Median warm build | Output bytes |
| --- | ---: | ---: | ---: |
| v2 with collected inputs | 6,957 ms | 12,832 ms | 8,998,579 |
| v3 with shared SDK | 7,727 ms | 68 ms | 6,097,464 |

The SDK accounted for 6,035,040 bytes of the v3 output. The elapsed times
exclude output hashing, upload, service latency and browser startup.
Other tests were running on the same machine, so use the raw JSON samples
to compare repeated local runs before drawing conclusions about latency.

## Published Desktop

Run `node scripts/bench/desktop.mjs https://YOUR-DESKTOP/` for a guest-accessible
Desktop. This separate probe starts a fresh Chromium context, opens the private
Python shell and checks two different answers before exiting. It measures time
to the Python prompt and then each expression separately. The prompt appears
before the interpreter bytes are needed. Counts include all getContent requests
from that context during each interval, including unrelated room activity.
Compare several runs on the same connection and record the publication version.

## Desktop startup budgets

```sh
node scripts/bench/desktop-startup.mjs ./pages/desktop/dist
node scripts/bench/desktop-startup.mjs https://YOUR-DESKTOP/
```

The first command serves the built page on loopback with gzip, emulates 40 Mbps
down and 30 ms latency in Chromium, and exercises the independent desktop
without an account or a working log server. The second includes the host, TLS,
runtime and a real shared room. The check creates a fresh browser context,
opens the desktop section twice in separate tabs and reshuffles a private
Fifteen board. It requires the second checkpoint to appear on both visits.

The limits are 500 ms to the shell's second animation frame, 2 seconds to
local controls, 300 ms to those controls on return and 100 ms from a cached
launch to the app's ready message. A miss returns exit code 1. Preparation
time before clicking and the first verified shared view are separate
measurements. The app budget applies to a prepared app, not any installed
program or a first Wasm compilation. Other browsers can reuse a verified
document even if they lack state-preserving iframe moves.

## Peer mesh, server cost and the finality guard

`npm run bench:mesh` (`mesh.mjs`) opens N real browser members of one notes page (each a fresh
profile, admitted by the online owner tab) on the same isolated host, for each member count in
`--members` (default `2,6,12`; members accumulate between sizes):

| Result field | What it is |
|---|---|
| `join.canAuthorMs`, `join.firstLinkMs` | per joiner: navigation to authoring enabled, and to its first direct link (`tendril.transport.status()`) |
| `formation` | after the last joiner can author: until every member holds `min(8, N-1)` links (Chronolog's ring), links per member, members short |
| `write` | a member writes (`backend.submit`); time until every other member renders it, host requests per write, pulls per write per receiver |
| `writeLinksOnly` | the same with every `pullAfter` failing at the host: a write reaches others only over links (a server-only build misses them all) |
| `signal` | a group signal (`tendril.signals`, cursor-like) to every member, and how it came (`via: peer / relay`) |
| `presence` | a presence section set on one member, visible in the others' `presence.entries()` |
| `idle`, `active` | server cost per page-minute (`cost-model.mjs`): with all members idle, then each writing a note and sending a signal once a minute |

The cost model prices what the front Worker saw with Cloudflare's list prices (the same as
Chronolog's `log-server-load.test.ts`): every request is a Worker request; one whose
`Server-Timing` names the page object (`object`/`do`), and every WebSocket upgrade, is a Durable
Object request; each client-to-host socket message wakes the object and bills 1/20 of a request.
Awake time is modelled (Miniflare never hibernates): the object sleeps 10 s after its last event,
`wakeups` counts events that found it asleep. R2, D1 and alarms are not visible here.

`--no-links` removes `RTCPeerConnection` from every member tab (no link can form; same build).
`--block REGEX` fails matching host requests throughout (e.g. a notary or finality route) and
`--write-block REGEX` only while the writes are measured. The bench reads presence and link
counters through the session the page registers with `tendril.transport.install` (it defines a
copy of the frozen `window.tendril` with that one method wrapped); the links' fact counters read
through the tab's port stayed 0 even when links delivered every write, so they are recorded but
not used.

`npm run bench:desktop-create` (`desktop-create.mjs`) fills a fresh isolated host with the
release's OS images as a deploy does (`scripts/fill-shared-images.mjs`, recorded as `fill`), then
creates Desktop pages one after another, as a workspace agent does (`setup new`, `init`, `deploy`),
from a workspace without the image package, and records what each creation sent the host:
requests, request bytes, and the part that went to the shared OS image routes
(docs/design/SHARED_OS_IMAGE.md). No page should send any of the image (`--max-page-bytes N` fails
the run when a page after the first sends more than N bytes). `prepareWorld` fills the host
whenever a page uses the desktop template, so `bench:desktop-os` gets a filled host too.
With the official template in place, the default private setup also fails above 58 host requests per Desktop. The template publication and the legacy setup comparison are counted separately.

Each page also says where its time went. The CLI processes run with `trace-preload.mjs`, which
writes a trace (next to the result, `<out>.<slug>.trace.jsonl`) of the phases the tools, kit, SDK
and Desktop setup mark (`traceSpan`: a plain call without the preload) and of every request the
processes make, with the code that made it. `phases.mjs` puts each moment in the innermost phase
running then (a marked span, else the CLI process: its startup, module loading and unmarked work,
else the bench between processes) and each host request in the phase running when the host got it:
`phases: [{ name, ms, totalMs, count, requests, bytes, sentBytes, receivedBytes }]`, where `ms` is
exclusive (the phases add up to the page's time) and `totalMs` includes nested phases. `pulls`
groups the page's `pullAfter` requests by process, phase and caller, with how many came back empty
(no entries, nothing more: a poll that waited), the domains and cursors asked for and the median
gap between them; `untraced` lists host requests no traced fetch made (WebSockets).

`npm run bench:desktop-os` (`desktop-os.mjs`) publishes the desktop template in the same kind of
world (created `--access write`, as the desktop e2e does: the owner claims it and the creating
workspace agent runs to admit devices) and measures, per fresh owner device: the desktop's marks
(`desktop.shell-visible`, `desktop.interactive`, `desktop.session-ready`) as a visitor's private
sandbox, "Sign in" until the shared launchers enable (`canWrite`), the private and the shared
shell's window and `echo` round trips, opening a shared app (Terminal REPL: process and window in
one operation), a second device seeing the shared shell's output, and a warm reload. Each step
records the host requests and routes it caused; a failed step leaves a screenshot next to the
result. `bench:gate` gates a desktop result against `budgets.desktop` (no failed step and host
requests per step always; times with `--enforce-times`).

`npm run bench:finality` (`finality-guard.mjs`) lists every `.finalized(` call in shipped code
(session, runtime, contract, CLI, templates). Each must be in `budgets.json` `finalityWaits` as
`opt-in` (the flow asked for finality, with the reason) or `debt` (a normal flow that still waits;
`maxDebt` may only go down). `bench:gate` runs it on every result's measured checkout, and gates a
mesh result against `budgets.mesh` (counts always; times with `--enforce-times`):

```sh
npm run bench:mesh -- --members 2,6,12 --idle-minutes 3 --active-minutes 3
npm run bench:gate -- --result test-results/bench/mesh-<stamp>.json
npm run bench:gate -- --result <mesh.json> --write-budgets   # refresh budgets.mesh from a baseline
```
