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
| `--scenarios LIST` | `cold,warm,converge,fresh-large,large,navigation,agent,cold-agent` (default all but `large`) |
| `--items N` / `--small-items N` | existing notes on the large (200) / small (10) page |
| `--rate-limit N` | raise the host's rate-limit bindings to at least N per minute (default 100000; `0` keeps production values such as PAGE_RATE 600/min) |
| `--shape email` | seed the small page like a mail dashboard: every other note a 5-16 KB body (use with `--small-items 80`) |
| `--throttle` | 4x CPU slowdown (CDP, measured page) + 150 ms RTT injected at the host |
| `--cpu N`, `--latency MS` | override either throttle component |
| `--root DIR` | measure another checkout's build (see "Stable baselines") |
| `--port N` | loopback HTTPS port (default 8795) |
| `--out FILE` | result path (default `test-results/bench/<timestamp>.json`) |
| `--cpu-profile` | save `.cpuprofile` files (page and every Worker, from worker start) of the first `cold` and `fresh-large` run and the last `cold-agent` run next to the result JSON and print their top self-time functions; profiling slows those runs |
| `--large-runs N` | cold visits per `large` variant (desktop, phone; default `--runs`) |
| `--large-ops`, `--large-notes`, `--large-deletes`, `--large-records`, `--large-state-bytes`, `--large-members`, `--large-removals`, `--large-waves`, `--large-member-role`, `--large-seed` | the large page's fixture (see "Large page") |
| `--large-phone-cpu N` | CPU slowdown of the `large-phone` variant (default 4) |
| `--skip-cold-object` | skip the large page's cold page-object visit (it restarts the local host) |
| `--headed`, `--keep` | show Chromium; keep the temporary world directory |

Every load also records the document's source (`documentFromServiceWorker`), first contentful
paint, and the cost of a first `readView()` plus a full `readEvents` loop (`readViewMs`,
`readEventsMs`), as an event-replaying derive would pay it.

Results are written as JSON to `test-results/bench/` (gitignored) after every
scenario, so a failing scenario is recorded (`scenarios.<name>.error`, `failures`)
without losing the others. Convergence observes unique note titles independently of card metadata; missing local or remote rendering fails after a bounded wait. Any failed scenario makes the benchmark and budget gate exit unsuccessfully, including scenarios without timing budgets and load/readiness timeouts. The console report has the metric table, boot phases,
the representative cold and warm waterfalls, and the busiest host endpoints.
`environment.loadAverageAtStart/AtEnd` record machine load; the run warns when
the load average exceeds half the CPU count, because then absolute numbers are
not comparable with a quiet run.

## What happens

1. **World setup** (`workspace.mjs`, ~20 s): untar the engine archive (a snapshot), start
   `startPackedHost` (`scripts/first-app-fixture.mjs`) with persistent temp storage,
   download `/downloads/tendriller-first-app.tgz` from that host, `npm install` the
   dist SDK/tools archives plus the Chronolog session/authority archives that match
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
   - `cold-agent` (runs last): the agent program is started and admitted, then the owner
     browser closes, so a new owner-account device must be admitted by the agent alone. Each
     run records when the agent reported the device admitted (`agentReportsAdmitted`, from its
     timestamped stdout), the browser's attestation request, the snapshot fetch status and the
     agent's host requests in between (`agentActivity`).
   - `navigation`: open a real note card and close its sheet repeatedly, recording `openMs`, `closeMs`, and document requests. Every sample requires the same document, restored URL, and preserved unsent draft; any document request fails the scenario.
   - `converge`: the owner tab authors a note through the real form; times until
     its own list shows it (`localMs`) and until the warm profile renders it
     (`remoteMs`). Both clocks are the same machine's `Date.now()`.
   - `fresh-large`: like `cold`, on the 200-note page; done when all notes render.
   - `large` (opt-in, see "Large page"): a long-lived page, cold on desktop and phone, warm
     reopens, and one visit on a cold page object.
   - `agent`: starts `tendril agent run` (admitted by the owner browser), then
     `tendril --page small command putNote … --wait materialized`; reports CLI time
     and time until the warm browser renders the note.

## Large page

`--scenarios large` adds a third page, `bulk`, seeded by `large-page.mjs` so it looks like a
long-lived page (defaults: 5,000 operations; 3,000 notes of 120 B-6 KB, 1,946 edits, 50 deletes and
4 inline records of 50-200 KB, ~5 MiB of note text alive at the end; 100 members admitted in 10
waves; 4 of them removed, one key rotation each). Plan and text are deterministic per `--large-seed`.

- **Operations**: the owner tab submits `putNote`/`deleteNote` through
  `window.tendril.application.backend.submit` in batches of 16; any rejection fails the setup.
- **Members**: each is a synthetic device of the owner account with its own ML-DSA-65 signing key,
  X-Wing (post-quantum) wrap key. Its signed enrollment proof is POSTed to
  `_tendril/peers/enrollment` from the owner's page origin, so the host attests it as it attests a
  browser, and the online owner admits it (`session.admitMember`, attested owner-account
  auto-admission). They join as writers (`--large-member-role writer`, set once through the
  Devices panel; `admin` keeps the page default) and never come online. At most 32 per wave (the
  host keeps 64 pending sign-ins).
- **Removals**: "Remove device" in the owner's Devices panel (`session.removeMember` with
  `rotateEpoch`), spread over the history, so later operations are sealed under new epochs.

`result.setup.bulk` records the seeding time (`opsMs`, `admitMs`, `removeMs`, `msPerOp`,
`msPerMember`, `msPerRemoval`). `node scripts/bench/large-page.mjs [--dry-run] [--keep] [--ops N ...]`
seeds the same page in a world of its own (`--dry-run` prints the plan only).

Then, for `large` (desktop, `--cpu`) and `large-phone` (390x844, `--large-phone-cpu`, default 4x),
`--large-runs` fresh profiles each make a cold first visit; afterwards the tab closes and the same
profile reopens the page in a new tab (`large-warm`, `large-phone-warm`). Besides the load metrics:

| Metric | Source |
|---|---|
| `dataRendered` | all notes rendered (the first data a user sees of this page) |
| `historyCurrent` | first session status with `extensions.history === 'current'` (`session/history.mjs`), watched through `window.tendril.application.backend.onStatus` |
| `snapshotProvisional`, `snapshotVerified` | Chronolog `status.snapshot`: the state rests on another device's snapshot bundle (`provisional`), then its background verifying replay verified it (the field leaves `provisional`) |
| `controlSnapshotProvisional`, `controlSnapshotVerified` | the same for the control state (`status.controlSnapshot`) |
| `backgroundReplayMs`, `controlReplayMs` | verified - max(`dataRendered`, provisional); null when no bundle was provisional (adopted and verified before the status showed it, or none adopted) |
| `backgroundMs` | from `dataRendered` until history is current and every provisional bundle verified |
| `backgroundRequests`, `backgroundBytes` | page and worker requests (Playwright) started in that window, and their header+body bytes |
| `backgroundSpanMs` (+ per-run `backgroundSpans`) | `tendril.perf()` history spans (host-sync, mailbox backfill, merges, snapshot import) started in that window |
| `snapshotBytes` | size of the imported snapshot (`participation:snapshot-import`) |
| `releaseSaved` | the page's Service Worker activated (the release is saved), before the warm reopen |

`large-cold-object` (skip with `--skip-cold-object`): Miniflare cannot evict a single Durable
Object, so every tab on the page is closed and the whole local host is restarted on its persisted
storage, making every Worker isolate and Durable Object cold (a superset of an idle page object).
The last desktop profile then reopens the page: `firstRequest` / `firstRequests` are its first
network requests to the page origin (path, status, TTFB, `Server-Timing`), `firstHostItems` the
host's first logged requests after the restart. The owner tab comes back afterwards, so `agent`
still finds a member online (the agent program also opens `bulk` and replays its history).

The perf gate budgets `large`, `large-warm`, `large-phone` and `large-phone-warm` as optional
scenarios pinned to their fixture (`options.large`); see `gate.mjs`.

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
| `firstItem` / `dataRendered` | first / all expected `#notes li` rendered (a warm reload may paint this device's persisted snapshot before the session opens; `tendrilReady` is then the time to current data, always waited for) |

Counters: `requests` (Playwright, page **and worker** requests started before
`dataRendered`), `transferBytes` (Resource Timing, page only), `requestBytes`
(Playwright header+body sizes), `hostRequests` / `hostWebSockets` (everything the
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
| `admission:admit-member` | this device admitted another one |
| `admission:phase:<phase>`, `admission:can-write` | first time this device reached an admission phase |
| `participation:directory`, `:mailbox`, `:snapshot-fetch`, `:snapshot-import`, `:link`, `:first-link`, `:passive-wait`, `:notifications-ready` | peer discovery, mailbox and snapshot transfers, peer links (`detail.kind`, `detail.route`) |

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

Action-multiplexed RPC routes (`POST peers/enrollment`, `POST peers/discovery`) are
split by their JSON `action` (`sync`, `enroll`, `mailbox`, `admissions`, `read`, …)
and record request body bytes (`requestBytes`).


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

### Measured post-quantum view-counter baseline (2026-12-03)

The ML-DSA-65/X-Wing cutover enlarged signing keys, wrap keys and attestations.
It also changed the amount of data transferred through Chronolog's lazy JSON
views. The three cold-load `vm.bridge.view` budgets use the five-run measurement
from the [Public service qualification run](https://github.com/werg/tendriller/actions/runs/47095190122),
with these exact identities:

| Evidence | Identity |
| --- | --- |
| Clean Tendriller source | `d1354c2d3c136f0e3d966cd5a780347107f3ca61` |
| Source tree | `f68cce8c84087fb91a90f41f967451ed0174773a` |
| Pinned Chronolog source | `5aaf220856b960fc7efaaaa49a148e81dc48675d` |
| Sealed engine SHA-256 | `11cdb3bb25a05f8fbaf263ecc0d65493c35e089822e2cdf2b6846ea32063de39` |
| `performance-report` artifact ID | `15715371383` |
| Downloaded report ZIP SHA-256 | `4d53635385fca7eb85c26ebf31241d29a27a1c4bacf6b86cf2fad789b3d04408` |
| Uncompressed `bench.json` SHA-256 | `3b3e5d1f53015aa8e1a1ff956c4c19230e756a6900c0d0386db0bdd565a1d3b4` |

The measurement ran `--runs 5 --scenarios cold,warm,fresh-large,cold-agent` with
10 small-page notes, 200 large-page notes and no CPU or network throttle. The
report records `dirty: false` and `buildChangedDuringRun: false`. A complete
pre-cutover comparison used source `b1816cc54406da540eb5d07fecf4b30f953bd625`;
its uncompressed `bench.json` SHA-256 is
`0d5e11988393528b934e4efbce61c17ce3034866485508fb732ab31284d22b5f`.

| Scenario | Pre-cutover bridge calls, in run order | PQ bridge calls, in run order | Enforced ceiling |
| --- | --- | --- | ---: |
| cold | 95, 144, 195, 246, 298 | 125, 224, 306, 388, 470 | 1,460 |
| fresh-large | 95, 144, 195, 246, 298 | 125, 224, 306, 388, 470 | 1,460 |
| cold-agent | 465, 537, 609, 672, 739 | 719, 801, 893, 985, 1,067 | 3,251 |
| warm | 36, 36, 36, 36, 36 | 55, 55, 55, 55, 55 | 80, unchanged |

All 20 corresponding runs have identical `kernel.materialize`, `vm.admit`,
`vm.authorize`, `vm.query`, `vm.reduce`, `vm.verify`, `vm.newContext` and reducer
`.calls` counts (reducer hashes normalized by `counterKey`). Each fresh run adds
one member, explaining the rising series. The benchmark opens Notes directly;
the measured worker counters do not include the separately recorded owner/agent
timelines or a Home page.

A bounded diagnostic using the real current `QuickJsSandbox` and `JsonBridge`
confirmed the transfer mechanism. It executed one fixed reducer over 1-, 5-, 10-
and 150-member maps, reading the same identity, role, label, membership and
attestation fields. The transaction author stayed fixed; only identity-shaped
map keys and fields changed from historical signing/wrap/signature widths
64/64/128 to PQ widths 3904/2432/6618 hexadecimal characters. An attested row
(including `admittedBy` and the attestation's repeated public/wrap keys) grew
from 981 to 23,727 JSON text units. The unchanged 4,096-unit inline and
8,192-unit fill limits therefore require more individual lazy field transfers.

| Map size | One row: historical / PQ bridge calls | All rows: historical / PQ bridge calls |
| ---: | ---: | ---: |
| 1 | 1 / 21 | 1 / 21 |
| 5 | 3 / 21 | 3 / 93 |
| 10 | 3 / 21 | 13 / 183 |
| 150 | 3 / 21 | 153 / 2,703 |

Every diagnostic invocation executed exactly one `vm.reduce` and checked all
returned values. These were data-shape controls, not signature-validation
fixtures. They support the format-cost explanation without changing VM inlining
or deterministic fuel rules.

Only the three exceeded `vm.bridge.view` ceilings were refreshed, using the
existing `3 * measured maximum + 50` rule: `470 * 3 + 50 = 1460` and
`1067 * 3 + 50 = 3251`. Warm-load, other counter and timing budgets remain
unchanged. Counter enforcement remains mandatory; the measured report passes,
and a value one above any refreshed ceiling still fails the gate.

## Limits

- Loopback only: real-world RTTs dominate far more than here; use `--throttle`.
- All browsers and the host share one machine; background load skews results
  (the report records the node, Chromium and git state and the load average).
- Every `cold`/`fresh-large` run admits another device, so membership grows by
  one per run.
- Synthetic owner session; no OAuth provider.

## Scale harness (`scale/`)

`node scripts/bench/scale/run.mjs --dir DIR --root BUILD --ops 2k,5k,10k --members 50,200,500 --removals 1,3,6`
grows one notes page through a ladder of sizes and measures it at every rung. Seeding runs from Node,
not a browser: real `ApplicationSession`s of the owner account (`scale/peer.mjs`, child processes)
opened from the host's genesis bootstrap like the agent program. One `admin` peer (admitted by the
owner's first browser, which then closes) runs admission + participation (it admits every new device and
writes checkpoints) and executes the bulk steps: `admitMember` of synthetic X-Wing members, `removeMember`
with key rotation. `--authors N` author peers (writers admitted directly by the admin) author the
deterministic notes workload (`scale/plan.mjs`, `--seed`) in parallel; they sync control but push only
their own envelopes (no folding of each other's ops), and each wave waits until the admin holds every
op. After each rung: an explicit checkpoint export/upload, a new Node device's attested admission and time
to current data (`--probe-admissions`), a cold Chromium visit plus warm reopen (bench `measureLoad`,
history current, IndexedDB usage; `--cold-runs`, `--no-browser`), host request log per route, workerd RSS,
host storage. `DIR` is kept; rerunning with a larger ladder grows the same page. Ports `--port`/`--front-port`
(8830/8831). `SCALE_CPU_PROF=1` writes `.cpuprofile`s of every peer under `DIR/profiles/`.

Focused probes without a host: `scale/kernel-bench.mjs` (per-op authoring/merge cost and checkpoint
size of the page's reducer), `scale/member-bench.mjs` (admitMember / rotation op size and time against
member count), `scale/reconcile-sim.mjs` (sync-v3 mailbox reconcile requests/bytes against history length
and tombstones), `scale/factset-cost.mjs` (host CPU per sync request against listed ids).
