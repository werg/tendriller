# Performance findings, December 2026 (Track Q)

Measured 2026-12-13/14 on a shared development machine (i7-1360P, 16 threads, 30 GB) that other
agents' builds and provers kept loaded. Until about 23:00 the load average was 14-50; after that
it was mostly 2-12. **No wall time here is a quiet-machine number.** Each run's load is in the
table below, and the heavy-load runs are labelled as such. A and B ran back to back so they
share the load. The ranking leans on deterministic counts (requests, bytes, signatures, hashing,
reducer calls), which do not depend on load. Chronolog-specific items are also in chronolog
`docs/PERFORMANCE.md`, and Chronolog OS items in chronolog-os `docs/PERFORMANCE.md` (both on
branch `perf-harness`).

**Top items.** (1) Without working WebRTC links the mesh ping-pongs rendezvous through the relay,
260 signed POSTs per member-minute while idle. Reproduced and fixed in chronolog (48a973ba).
(2) A large page's warm reopen refolds its whole history (25 s at 2,000 operations). Past the
tab's 30 s boot timeout it never opens; the candidate's second reopen looped. (3) Rendezvous
frames are signed HTTP POSTs during log open: warm reload +48 % on the candidate, desktop warm
reload 1.6 s -> 7.2 s. (4) Change notices still make every member pull. An active page's bill is
77-87 % Durable Object duration, because its pushes keep the object awake.

Builds compared:

- **base**: production, tendriller `origin/main` 562a2c66 (host peer relay, no mesh).
- **int**: the deploy candidate, tendriller `integration` b03d1ad7 (peer mesh, one presence,
  chronolog 771ba027). Its `scripts/bench` (with the extensions below) measured both, via `--root`.
- **n2** (tendriller `chronolog-no-notary`): not ready during this run; every harness here takes
  `--root`, so it runs unchanged on it.

## What was run

All runs: Chromium 158 headless, the packed engine under Miniflare on loopback behind the HTTP/2
front, Node 22 for Tendriller and Node 24 for Chronolog OS, no CPU or network throttling unless
stated. Runs went through a serial runner that waits up to 5 minutes for load below 8 and at least
6 GB free, then starts anyway. Until about 23:00 load never fell below 12, so those runs (ab-1,
ab-base-2, mesh-int, the desktop smoke, bench-os) are **heavy-load numbers**. After that it
dropped to 2-12 at times; the runs from then on (ab-2b pair, mesh-base, mesh-int-nolinks,
mesh-int-cost) are moderate-load numbers, still not quiet-machine numbers on a 16-thread host
shared with other agents. The load at start and end is in each result's `environment`.

| Run | Command (from `~/tendriller-perf`) | Load start -> end |
|---|---|---|
| ab-base-1 | `node scripts/bench/run.mjs --root ~/tendriller-perf-base --runs 5` | 13.7 -> 19.3 |
| ab-int-1 | `node scripts/bench/run.mjs --root ~/tendriller-perf --runs 5` | 16.3 -> 16.7 |
| ab-base-2 | the same with `--cpu-profile` (profiles of the first cold load, warm reload and fresh-large load) | 18.9 -> 16.2 |
| ab-int-2 | the same on int | failed in setup: disk full (`SQLITE_FULL`) |
| ab-int-2b, ab-base-2b | the profiled pair again, back to back when the machine was quietest | 6.4 -> 11.9, 7.4 -> 6.1 |
| mesh-int | `node scripts/bench/mesh.mjs --members 2,6,12 --idle-minutes 3 --active-minutes 3` | 12.6 -> 54.5 |
| mesh-int-nolinks | `node scripts/bench/mesh.mjs --members 6 --no-links --idle-minutes 3 --active-minutes 3 --formation-timeout 30` | 6.1 -> 7.7 |
| mesh-base | `node scripts/bench/mesh.mjs --root ~/tendriller-perf-base --members 2,6 --idle-minutes 3 --active-minutes 3 --formation-timeout 30` | 7.7 -> 3.7 |
| mesh-int-cost | `node scripts/bench/mesh.mjs --members 2,6,12 --idle-minutes 2 --active-minutes 2` (push-counting cost model) | 6.2 -> 16.4 |
| warm-base-3, warm-int-4 | `node scripts/bench/run.mjs [--root ...] --scenarios warm --runs 5 --cpu-profile` | 5.8 -> 6.1, 5.9 -> 8.0 |
| desktop smoke (int) | `node scripts/bench/desktop-os.mjs --runs 2 --commands 1` | 13.1 -> 17.2 |
| desktop-int | `node scripts/bench/desktop-os.mjs --runs 3 --commands 5` | 5.9 -> 4.6 |
| desktop-base | the same with `--root ~/tendriller-perf-base` | 4.6 -> 2.5 |
| desktop-int-qw | desktop-int on a `dist` rebuilt with 64955482 and 21aba284 (int dist kept at scratchpad `dist-int-b03d1ad7`) | 4.6 -> 4.4 |
| large-base, large-int | `node scripts/bench/run.mjs --scenarios large --runs 1 --large-runs 2 --large-ops 2000 --large-state-bytes 2097152` (reduced fixture: 2000 ops, 2 MiB state). The first attempt failed in setup on both builds (fixture notes above the app's 2,000-character limit; fixed in 68874ce9) | failed |
| large-base2, large-int2 | the same after the fixture fix | 2.5 -> 6.2 (base), 3.4 -> 6.0 (int; its second warm reopen timed out) |
| bench-os | chronolog-os `node scripts/bench-os.mjs --engines wasm,interp,jit --vm` (see chronolog-os `docs/PERFORMANCE.md`) | 18-50 |

Compare with `npm run bench:compare -- A.json B.json` (Mann-Whitney U, p < 0.05). The result
files are not committed.

## A/B: production (base) vs deploy candidate (int)

Medians of 5 runs per side (converge and agent: 10 operations), interleaved, under load 14-21.
"sig." is p < 0.05.

| Scenario | Metric | base | int | Change | |
|---|---|---:|---:|---:|---|
| converge | write -> visible on the other browser | 836 ms | **212 ms** | -75 % | sig. |
| agent | CLI write -> visible in the browser | 1978 ms | **1174 ms** | -41 % | sig. |
| agent | ... after the CLI returned | 784 ms | **-30 ms** (before it returns) | | sig. |
| cold | tendrilReady | 4707 ms | 5713 ms | +21 % | n.s. (p 0.15) |
| cold | dataRendered | 9536 ms | 10319 ms | +8 % | n.s. |
| cold | host requests | 122 | 128 | +5 % | sig. |
| warm | tendrilReady (log open) | 2838 ms | **4169 ms** | **+47 %** | sig. (p 0.008) |
| warm | `worker:log-open` span | 2008 ms | 3230 ms | +61 % | sig. |
| warm | host requests | 16 | 31 | +94 % | sig. |
| warm | `sendSignal` POSTs per load | 2 | 17 (7-19) | | |
| warm | ML-DSA verifications | 60 | 105 | +75 % | |
| warm | SHA-256 bytes | 4.83 MB | 5.66 MB | +17 % | |
| fresh-large | dataRendered (200 notes, new device) | 14671 ms | 16574 ms | +13 % | n.s. |
| fresh-large | host requests | 122 | 157 | +29 % | sig. |
| fresh-large | `sendSignal` POSTs per load | 0 | 29 (8-31) | | |
| fresh-large | reducer calls / VM image restores | 0 / 0 | 200 / 199 | | |
| cold-agent | dataRendered | 11684 ms | 11429 ms | -2 % | n.s. |
| cold-agent | host requests | 128 | 148 | +16 % | sig. |
| all loads | bytes transferred (compressed) | 2.26 MB | 2.30 MB | +1.6 % | sig. |

The quietest pair (ab-int-2b then ab-base-2b, load 6-12, with the CPU profiler on the first cold,
warm and fresh-large load) shows the same shape with less noise:

| Scenario | Metric | base | int | Change | |
|---|---|---:|---:|---:|---|
| converge | write -> visible on the other browser | 651 ms | 146 ms | -78 % | sig. |
| warm | tendrilReady | 1657 ms | 2448 ms | +48 % | sig. (p 0.008) |
| warm | `worker:log-open` span | 1194 ms | 1722 ms | +44 % | sig. |
| warm | worker CPU busy / of it ML-DSA signing (profile) | 1119 / 145 ms | 1532 / 409 ms | +413 / +264 ms | |
| cold | dataRendered | 7232 ms | 8951 ms | +24 % | sig. |
| cold-agent | tendrilReady | 3032 ms | 4916 ms | +62 % | sig. |
| fresh-large | dataRendered | 10487 ms | 13704 ms | +31 % | p 0.056 |
| fresh-large | worker CPU busy (profile) | 3254 ms | 5882 ms | +81 % | |
| fresh-large | ... in the reducer (`reduce`) / CBOR `decode` | 528 / 506 ms | 1480 / 953 ms | +952 / +447 ms | |

**Warm reload on its own.** Warm-only pairs (`--scenarios warm`, nothing else online but the
owner tab; load 5-8): warm-base-3 vs warm-int-4, 5 runs each. tendrilReady **1200 -> 1773 ms
(+48 %, p 0.15)**. Host requests 16 -> 22 (p 0.008). `sendSignal` 2-3 -> 6-7 per reload. That
is the same magnitude as in the full sequence, so the regression does not need extra peers
online. An earlier 3-run int warm-only run (warm-int-3: 1254 ms, worker busy 767 ms) was the
fast outlier and is not used. The profiles of the first warm reload in this pair show the worker
**equally busy on both builds (1154 vs 1169 ms)**. Signing grows by 126 ms (257 -> 383 ms) and
other JS shrinks. `worker:log-open` grows by 345 ms (839 -> 1184 ms) and the longest idle gap
by 190 ms. So at moderate load the regression is time spent waiting on serial host round trips
(the signed rendezvous POSTs sent during log open), not CPU. Under heavy load (ab-1) signing
CPU added to it.

The mesh does what it is for: writes reach other members 4x faster and before the writer's own
CLI returns. Page opens pay for it: a warm reload is 1.3 s slower and makes twice the host
requests. Most of that comes from WebRTC rendezvous sent as signed HTTP POSTs (finding 3).

## Peer mesh: what members wait for and what the server pays (int)

`mesh-int`: N real Chromium members (fresh profiles, separate access) on one notes page, joined
three at a time; load 12 at the start, 55 at the end (12 browsers). Write = a note added on one
member until it renders on every other; "links only" fails every `pullAfter` during the writes.
Cost: everything the front saw, per member-minute, priced with Track R's model (Workers
$0.30/M requests; Durable Object $0.15/M requests, $12.50/M GB-s at 128 MB, incoming socket
messages 20:1, hibernated objects free).

| | 2 members | 6 members | 12 members |
|---|---:|---:|---:|
| join -> can author (median) | 6.2 s | 18.3 s | 52.7 s |
| join -> first link (median) | 16.4 s | 26.6 s | 84.0 s |
| last join -> every member at its overlay link count | 7.7 s (1 link) | 17.9 s (5) | within 180 s (7) |
| write -> visible on all (median / p90 last receiver) | 144 / 283 ms | 397 / 469 ms | 733 / 1017 ms |
| ... links only, pulls failing | 166 ms, 0 missed | 553 ms, 0 missed of 25 | 617 ms, 0 missed of 55 |
| host requests per write | 6.8 | 8.4 | 12.4 |
| group signal (median, all via peer) | 28 ms | 21 ms | 50 ms |
| presence update (median) | 32 ms | 43 ms | 72 ms |
| idle requests / member-minute | 0.67 | 0.67 | 0.61 |
| held sockets / member | 2 | 2 | 2.08 |
| active requests / member-minute (1 write + 1 signal / member-minute) | 7 | 15 | 22.5 |
| ... of which `pullAfter` | 86 % | 93 % | 96 % |
| modelled $/page-month, idle / active | 0.017 / 0.18 | 0.052 / 1.17 | 0.095 / 3.50 |

Base (`mesh-base`, no mesh, the cost model counting the object's pushes; load 2-8, the quietest
run of the session):

| base | 2 members | 6 members |
|---|---:|---:|
| write -> visible on all (median / p90) | 381 / 539 ms | 613 / 656 ms |
| host requests per write | 7 | 15 |
| group signal (median, relay) | 53 ms | 194 ms |
| idle requests / member-minute, $/page-month | 0.67, $0.017 | 0.67, $0.052 |
| active requests / member-minute | 8 | 15.1 |
| active: object awake, $/page-month | 33 %, $1.62 | 97 %, $5.29 |

The int rerun with the push-counting cost model (`mesh-int-cost`; 2-minute windows; load 6 -> 16,
heavy by the end) agrees on requests, and adds what dominates the bill:

| int, pushes counted | 2 members | 6 members | 12 members |
|---|---:|---:|---:|
| last join -> every member at its overlay link count | 9.9 s | 22.1 s | 7.6 s |
| write -> visible on all (median / p90) | 72 / 140 ms | 293 / 362 ms | 450 / 669 ms |
| host requests per write | 7 | 13.4 | 19 |
| idle: requests / member-minute, object awake, $/page-month | 1, 0 %, $0.026 | 1, 0 %, $0.078 | 1, 0 %, $0.156 |
| active: requests / member-minute | 7 | 15 | 25.8 |
| active: object pushes per window, object awake | 4, 33 % | 12, 98 % | 26, 99 % |
| active: $/page-month (Workers / DO requests / DO duration) | $1.58 (0.18 / 0.01 / 1.38) | $5.28 (1.17 / 0.04 / 4.08) | $8.22 (4.01 / 0.08 / 4.12) |

At 6 members int and base see the same requests per member-minute (15) and cost the same
($5.28 vs $5.29): the mesh removed the relayed signals but not the pulls. **Object duration is
77-87 % of an active page's bill.** Every write's change notice is a push from the page object,
and with about one write per member-minute the object never stays quiet for the 10 s it needs
to hibernate. Two levers, both for Track R: (1) when a write reached the members over links
(finding 4), send no notice at all, or one debounced notice per few seconds for members without
links; (2) let members that hold links skip the object for change notices entirely, so the
object wakes only for submits and for members that only reach it through the relay. Requests
alone would never show this; only the push-aware model (e3758a6d) does.

The mesh carries everything: links-only writes reach every member with nothing missed, signals and
presence never touched the relay. The server still pays per write as if there were no mesh: each
receiver pulls the public (GET) and the private (POST) domain after every change notice, so active
requests per page grow with N^2 (14, 90, 270 a minute). The modelled cost in this table is Worker
requests only; this run's front did not yet count the object's pushes (fixed in e3758a6d; see the
`mesh-int-cost` table above). At 12 members every member held exactly the 7 links its build's ring overlay wants
(`wantedNeighbours`, fanout 4, distances 1, 2, 4, 6); this run's harness expected 8 and reported a
timeout, fixed in 91b04f8c.

## N2 (`chronolog-no-notary` 625502b6: Chronolog 33017f98, ws-wake) vs int and base

Same harness, serial, load 5-10. The runs measured `~/tendriller-n2` at 625502b6. That branch has since
merged `83c3beac`, which carries the hello fix and the per-session mesh, so the no-links row below
predates both.

| | base 562a2c66 | int b03d1ad7 | N2 625502b6 |
|---|---:|---:|---:|
| warm reload: usable (ab, median) | 1657 ms | 2448 ms | 1801 ms (-26 % vs int, p 0.008; +9 % vs base, n.s.) |
| warm reload: `worker:log-open` | | 1722 ms | 1282 ms (-26 %, p 0.008) |
| warm reload: document from the service worker | yes | yes | **no** (ttfb 3.7 -> 53 ms, p 0.008) |
| warm reload: host requests | 17 | 24 | 26 |
| warm reload: rendezvous POSTs (median, range) | 2.5 (2-3), 19 KB | 7 (6-18), 150 KB | 9 (7-13), 78 KB |
| cold: data rendered | 7232 ms | 8951 ms | **3307 ms** (-63 % vs int) |
| cold: host requests | 123 | 130 | 79 |
| cold: rendezvous POSTs | 0 | 2 | 5 (2-9) |
| converge: remote write visible | 651 ms | 146 ms | 159 ms |
| mesh, 6 members: idle req/member-minute ($/page-month) | 0.67 ($0.05) | 1 ($0.08) | **0 ($0)** |
| mesh, 6 members: active req/member-minute ($/page-month) | 15.1 ($5.29) | 15 ($5.28) | **3 ($4.43)** |
| mesh, 12 members: active req/member-minute ($/page-month) | | 25.8 ($8.22) | **2.9 ($4.72)** |
| mesh, 12 members: write visible on all (median) | | 450 ms | 534 ms (p90 1135 ms) |
| no WebRTC, 6 members: idle req/member-minute ($/page-month) | | 260 ($35.50) | 224 ($31.07) |
| desktop warm reload: session ready / host requests | 1551 ms / 16 | 7199 ms / 121 | 6720 ms / 49 |
| desktop shared echo round trip | 80 ms | 181 ms | **786 ms** (p 0.000, worse) |

- **Rendezvous POSTs did not go away.** N2 sends signal frames as `POST log/relaySignalFrame`
  (about 8.6 KB each, against 21 KB for int's `sendSignal`), not over the page socket. The count
  per warm reload is the same as int's or higher (9 vs 7). Bytes are halved. On the desktop the
  warm reload sends 19 relay POSTs (int: 41 `sendSignal`); 39 of 182 answered `400
  SIGNAL_UNAUTHORIZED` (int: 25 of 273). The ws-wake part works: the pull fan-out per change is
  gone (12 members active: 23 `pullAfter` against 298), and idle meshes with links send nothing.
- **The warm document is no longer served by the service worker** (`documentFromServiceWorker`
  1 -> 0 on every run; ttfb +50 ms, runtime start +50 ms). That looks like a regression in the
  N2 branch's page shell, not a Chronolog change.
- **Desktop shared echo is 4x slower** (786 ms against int's 181 ms round trip, 15 of 15 samples).
  The peer sees the shared echo faster than on base (1574 vs 3054 ms) but slower than on int
  (295 ms).
- **Without WebRTC N2 still ping-pongs** (4,023 relay POSTs in 3 idle minutes at 6 members):
  33017f98 predates the hello fix. The coordinator's run on `83c3beac` measured 11.33.
- **Large page (2,000 operations, `large-n2`): authoring is 5.5x slower and the warm reopen
  still never opens.** Seeding the 2,000 operations took 711.6 ms per operation, against 133.7
  (base) and 129 (int). The cold first visit was ready in 6.6 s, with the list rendered at
  55.9 s (base 3.2 / 28.6 s). The first warm reopen timed out after 300 s, with 7 boots and 148
  relay POSTs, as int's second one did. The cause shows in the code: `#rebuildDomainEngineNow`
  caches only the settled prefix (`#settledEngines`). Every rebuild applies all provisional facts
  again onto a clone, so each rebuild costs O(provisional facts), and so does every open. On N2
  everything written in the last 5 minutes is provisional (the host's slack), and while the bench
  seeds, that is the whole history. Chronolog `perf-fold` keeps the live fold across
  reopen, which covers the open. A rebuild inside a session still refolds every provisional fact.
  The next cut is to cache the live fold the way the settled one is cached: reuse it while the
  provisional facts keep their prefix, and keep authored writes off it. (The run warned that
  `~/tendriller-n2` was rebuilt while it ran, and load rose from 5 to 12.)
- **Finality on N2 works: a write is final 305 s after it is made** (`mesh.mjs --members 2
  --finality-minutes 8` on c21e90c8, which is 28e30da5 plus the a20f857a pin). Both members listed the write
  among the log's final commands (`history({ final: true })`) 305,382 ms after it was submitted,
  which is the host settlement's slack (300 s) plus its interval (5 s). So the local stack has its
  anchor key (the service key), and the Durable Object alarm anchors. "Nothing becomes final" in
  the earlier note was wrong: runs that end within 5 minutes of their last write never see
  finality. What that note described is the 5-minute provisional tail, and the fold now handles it
  (Chronolog `perf-batch5`, the live fold goes on from itself).

## Harness extensions (tendriller `perf-harness`)

| What | Where | Gate |
|---|---|---|
| Peer mesh with N real browser members: join, first link, formation to the links the build's ring overlay wants, write -> visible on every member (default and links-only), group signal and presence latency | `scripts/bench/mesh.mjs` (`npm run bench:mesh`) | `budgets.mesh` at 2, 6, 12 members (counts always, times with `--enforce-times`) |
| Server cost per page-minute, idle and active: Worker and Durable Object requests, incoming socket messages, bytes, held sockets per member, modelled DO wakeups and awake time, USD per page-month (Track R's prices) | `scripts/bench/cost-model.mjs`, socket counters in `scripts/harness/front-worker.mjs` | `budgets.mesh.*.counts` (`idle/active.requestsPerMemberMinute`, `socketsPerMember`; USD once a push-counting run refreshes them) |
| No normal flow awaits finality: every `.finalized(` call in shipped code is listed as `opt-in` or `debt` | `scripts/bench/finality-guard.mjs` (`npm run bench:finality`) | `budgets.finalityWaits` (`maxDebt` 13; an unlisted call fails `bench:gate`) |
| Desktop in a browser: desktop marks, sign-in until write capability, private and shared shell windows, `echo` round trips, a shared app window (process + window in one operation), a peer's view of the shared shell, warm reload; host requests and routes per step, boot timeline, screenshots of failed steps | `scripts/bench/desktop-os.mjs` (`npm run bench:desktop-os`) | `budgets.desktop` via `checkDesktop` (no failed step, host requests per step; times with `--enforce-times`); budgets to be written from the first desktop A/B |
| Chronolog OS in process: createOs, first prompt, commands, install, window open, keystroke, RISC-V hot loop and Linux boot per engine (wasm, interp, JIT; a JIT retiring 0 instructions fails), finality waits on a log that never anchors | chronolog-os `scripts/bench-os.mjs` | chronolog-os `scripts/bench-os-budgets.json` (`--check`) |
| `--block` / `--write-block REGEX` (fail matching host routes throughout / during writes), `--no-links` (no RTCPeerConnection) | `mesh.mjs`, `desktop-os.mjs` | |
| `--cpu-profile` also profiles the first warm reload; the cost model counts the object's socket pushes as calls into it (one per 50 ms burst) | `run.mjs`, `cost-model.mjs`, `front-worker.mjs` | |

Tests: `node --test scripts/test/bench-mesh-cost.test.mjs scripts/test/bench-gate.test.mjs`.

## Ranked findings

Ranked by user-visible wait first, then by server cost. "Gain" is an estimate from the counters
above; wall-time gains were measured under heavy load and scale down on a quiet machine.

### 1. Without WebRTC the mesh never stops dialling: 260 requests per member-minute, idle

- **Evidence** (`mesh-int-nolinks`: 6 members with `RTCPeerConnection` removed, as when WebRTC is
  disabled by policy or an extension; load 6-10). Idle: 4,659 `sendSignal` POSTs in 3 minutes,
  **260 requests per member-minute**, every one a Durable Object request, the object awake 100 %
  of the time: **$35.50 per idle page-month** (with links: $0.05). Active: 193 requests per
  member-minute, $26.82. A write takes **7.8 s** median (p90 10.6 s) to reach the other members
  (with links 0.4 s; base's relay 0.65-0.84 s) and costs 281 host requests, 263 of them
  rendezvous POSTs. Signals arrive in 2.1 s and presence in 1.2 s through the relay.
- **Why** (reproduced in chronolog, `~/chronolog-worktrees/perf` 48a973ba). An answer to a
  rendezvous `hello` is itself a dial, whose hello the peer answers in turn. `LogPeerMesh#heardDial`
  (`log-peer-mesh.ts`) answered every hello without looking at `#holds`, so a pair whose links
  always fail ping-pongs hellos through the relay as fast as it carries them. The mesh's own
  dials do back off: in a 20 s in-process run with 3 unlinkable members, 13 dials failed against
  1,137 answers, for 1,200-1,300 rendezvous signals. In the browser each signal is a signed POST
  (finding 3), so the worker spends its time signing and the object verifying, and the ordinary
  relay path (change notice -> pull) runs 10x slower than on base.
- **Fixed in chronolog** (48a973ba, on chronolog's `perf-harness`, not in Tendriller's pin): a peer
  held after a failure is answered once per hold window. The first answer stays immediate, since
  both ends must dial. In-process: 1,200-1,300 -> 54 rendezvous signals in 20 s. Test:
  `log-peer-mesh-unlinkable.test.ts`; applying the mutation by hand brings back 1,216 signals and
  the test fails. The existing mesh, fact and signal tests pass. **Not yet measured in the
  browser:** that needs a Tendriller pin bump. **Still to do:** (a) a page with no
  `RTCPeerConnection` should not send or answer hellos at all. The tab knows; the worker opens
  `peers: { endpoint }` regardless (`docs/tutorial/shared/helpers/page-worker.mjs`,
  `session/worker.mjs`). (b) Track the bench's `--no-links` request rate in `budgets.mesh`.
- **Gain.** With the chronolog fix, the redial backoff bounds rendezvous: 54 signals per
  member-minute at the test fixture's 1-8 s backoff, fewer at the 1-60 s default. With (a), an
  idle WebRTC-less page drops from $35.50 to about $0.05 per month. Writes go back to the relay's
  ~0.7 s for those users, and the server loses its worst case. Pairs whose ICE never connects
  (strict NATs without TURN) hit the same loop, so this matters even where WebRTC exists.

### 2. A large page's warm reopen refolds its whole history, and past the 30 s boot timeout it never opens

- **Evidence** (`large-base2`, `large-int2`: a notes page with 2,000 operations, 1,220 notes and
  2 MiB of text, opened by a fresh device and then reopened; load 2.5-6). Cold first visit:
  ready in 2.8-2.9 s on both builds, list rendered after 28.2 s (base) / 25.0 s (int). **Warm
  reopen: `worker:log-open` takes 24.8 s on base (ready 25.5 s); the same 4x-throttled "phone"
  takes 25.8 s.** A reopen does more work than the cold visit: 2,000 reducer calls with 1,999
  QuickJS image restores, 6,020 ML-DSA verifications (3 per op), 110 MB of CBOR decoded and
  202 MB hashed, against 18 verifications and 6 MB hashed cold. On int the first reopen finished
  in 24.6 s. **The second never finished:** in 300 s it booted the page 8 times (8 `log/boot`, 8
  `log/page`, 8 sockets) and sent 345 rendezvous POSTs. The run fails with
  `large-warm: 1 load(s) timed out`.
- **Why** (from the code; the loop is visible in the routes). (1) The only fold state a device
  persists is an installed published checkpoint (`checkpointBases`, `log-session-store.ts` `cb`
  keys). `#rebuildDomainEngineNow` (`log-session.ts`) starts from that base, or from the genesis,
  because `#settledEngines` lives in memory only. With no fresh published checkpoint (owners
  publish every 256 facts but at most every 5 minutes, and nothing is final without anchors),
  every reopen refolds and re-verifies the whole history. (2) The tab gives the worker 30 s to
  open (`browser-tab-owner.ts`, `timeoutMs ?? 30_000`). `BOOT_TIMEOUT` counts as transient
  (`session/browser.mjs` `TRANSIENT_CODES`), so `openBrowserOwner` starts a new worker, which
  starts the fold again from zero and dials every peer again. Once a reopen needs more than 30 s
  (int's rendezvous adds a few seconds to base's 25 s), the page loops forever. On base it
  happens a little later, at roughly 2,400 operations.
- **Fix.** (a) Persist the device's own fold as a local checkpoint base: the state root plus the
  last folded fact, written after a fold settles or debounced. A reopen then extends it with the
  tail, which is the reader-starts-from-checkpoint rule applied to the device's own work.
  (b) Make the boot timeout a liveness timeout: the worker already streams its timeline to the
  tab, so a fold in progress should extend the deadline. A retry must not restart a fold that
  is progressing. (c) Skip re-verifying facts already held (chronolog finding 11), and fold a
  batch per VM context instead of restoring the image per op (finding 5).
- **Gain.** A large page opens at all on a warm device. With (a), the warm reopen goes from
  25 s to about the cold visit's 2.8 s ready mark. The 3 verifications per op disappear from
  every open.
- **Done (round 2).** (a) Chronolog `perf-fold` (on batch5): each fold of a domain with at least
  32 facts is kept as `fs/<domain>` in the device store, with a digest of the ordered fact ids,
  the authority facts up to the last one, the latest withdrawals and the published base. A
  reopen restores it when the facts held begin with exactly those facts and folds only the
  rest; any difference discards it. In process a 2,000-fact page reopens in 474-735 ms with no
  reducer calls (2,600 ms and 2,000 calls when refolded). The reopen does no reducer work at
  all, which is where the 6,020 verifications were. The end-to-end number on this bench needs a
  Tendriller build that vendors it. (b) Tendriller `boot-liveness` (on `83c3beac`): the worker
  posts a heartbeat every 5 s while it opens. The tab's `timeoutMs` now bounds silence, not
  duration, so a worker that is still folding is never restarted. `onProgress` reports the
  heartbeat, and the shared connection view says the history is loading after 10 s.

### 3. WebRTC rendezvous goes out as one signed HTTP POST per ICE candidate, during log open

- **Evidence.** A/B warm reload: `sendSignal` POSTs 2 -> 17 per load (7-19), 431 KB uploaded,
  `worker:log-open` 2008 -> 3230 ms (+61 %, p 0.008), ML-DSA verifications 60 -> 105, SHA-256
  4.83 -> 5.66 MB. Fresh device on a 200-note page: 0 -> 29 POSTs, 788 KB up. Desktop, 2 devices,
  one session: 176 `sendSignal` POSTs, 4.7 MB up (27 KB each), 17 answered 400. In the warm
  waterfall the first POST leaves 33 ms after `log/boot` and the rest interleave with the log
  open's own requests, with CPU gaps of 150-500 ms between them. Profiles of the
  first warm reload at load 6-12: the worker is busy 1119 ms on base and 1532 ms on int, and
  ML-DSA signing accounts for 264 ms of the 413 ms difference (145 -> 409 ms); the rest is CBOR and
  SHA-256 around the same frames. Under load 14-21 the same work cost 1.2 s of log open.
- **Why.** The mesh starts dialling as soon as the session exists. `transport-webrtc`
  negotiation trickles ICE by default (`negotiation.ts:43`); each SDP and each candidate is a
  signal frame (`log-application.ts:2973` `relay`) sent as `LogSession.sendSignal`
  (`log-session.ts:1245`), a new signed host request (`signHostRequest`, ML-DSA) wrapping a signed
  frame (`signLogSignalFrame`): two signatures, one service verification and about 27 KB per
  candidate, one Durable Object request each. Meanwhile the page holds an open signals WebSocket
  that is only used to receive.
- **Fix.** (a) Start dialling after `worker:log-opened` (or when the tab is idle): a warm reload
  needs the log, not links. (b) Gather candidates for up to ~150 ms and send one frame per
  offer/answer (non-trickle on the first attempt, trickle only for late candidates). (c) Send
  frames up the already-open signals socket: authenticated once at upgrade, no per-frame host
  request signature, and incoming socket messages bill at 20:1. (d) Sign the frame, not the
  carrier (Track P: session MAC for the carrier).
- **Gain.** Warm reload back to ~2.8 s (-1.2 s, -15 requests); -13 to -29 object requests and
  -0.4 to -0.8 MB upload per page open; desktop sessions about -150 requests and -4 MB.

### 4. Every change notice makes every receiver pull every domain, even when the link delivered it

- **Evidence.** Mesh: 86-96 % of active requests are `pullAfter`; 2.2-2.8 pulls per write per
  receiver; active requests per page 14 / 90 / 270 a minute at 2 / 6 / 12 members (N^2).
  Links-only writes (all pulls failing) miss nothing. Chronolog's in-process check sees the same
  (23.6 pulls/min at 6 members, 45 at 12: chronolog `docs/PERFORMANCE.md` finding 8).
- **Why.** `LOG_CHANGED_SIGNAL` -> `#kick(0)` -> a full sync of all readable domains
  (`log-application.ts` around 3136, `log-session-sync.ts` around 193); the notice does not
  say which domain changed or to what head.
- **Fix.** Put `{domain, head}` (or the fact ids) in the notice; a receiver that already holds the
  head (from a link) does nothing, others pull only that domain. Track R's mailbox/rendezvous
  branch goes further (at most one background request per member-minute).
- **Gain.** Active requests per member-minute from 15 to ~2 at 6 members and from 22.5 to ~2 at 12;
  modelled cost at 12 members from $3.50 to under $0.40 per active page-month.

### 5. Warm and cold opens still pay full log-open work, and a fresh device folds every op

- **Evidence.** fresh-large (200 notes): `dataRendered - tendrilReady` is 8-9 s on both builds
  under load; int runs the reducer 200 times with 199 QuickJS image restores (`vm.reduce`,
  `vm.image.restore`), base 0. Cold load decodes 4.7 MB of CBOR and hashes 6.0 MB per visit on
  both builds. Profiles of the first fresh-large load at load 6-12: worker busy 3254 ms on base,
  5882 ms on int; the reducer (`reduce`) 528 -> 1480 ms and CBOR `decode` 506 -> 953 ms account
  for 1.4 s of the 2.6 s difference (the page worker is minified, so the profile names
  functions such as `reduce`, `decode`, `sign`, not source lines).
- **Fix.** Fold a batch of ops in one VM context instead of restoring the image per op; serve a
  verifiable checkpoint (the fold root the members already sign) so a fresh device starts from it
  and replays only the tail; keep the warm device's fold and skip re-verifying facts it already
  holds (chronolog finding 10). Chronolog finding 5: a sync that brings nothing new refolds every
  provisional fact, and with no finality that is the whole history.
- **Gain.** Fresh device on a 200-note page: several seconds; scales with page age.

### 6. Normal flows that still wait for finality (13 call sites left)

- **Evidence.** `npm run bench:finality`; `budgets.json` `finalityWaits` lists each. With no
  notary (the `chronolog-no-notary` candidate) each of these hangs forever.
- **Fixed here.** VFS file writes and removes (64955482), shared app window open
  (`submitProcessWindow`, 21aba284).
- **Left, by cost to users:** derived commands (`derived-command.mjs:45`), virtual HTTP effects in
  the desktop (`process-views.mjs:222`), VM runs with deferred attestation
  (`sandbox-tools.mjs:203`), CLI proc timers (`proc-timers.mjs:99`), Home links and unlinks
  (`log-home.mjs`, `log-home-guardians.mjs`, `connect-arrival.mjs`), private publication
  (`private-publication.mjs:207, 310`), fork seed (`log-forks.mjs:355`). In Chronolog: key
  delivery to a newly admitted member waits for its admission to be final (~10 minutes with the
  default slack) and `history()` lists final commands only (chronolog findings 5-6).
- **Fix.** Resolve on `materialized()`; keep `finalized()` behind an explicit `settle` option.

### 7. Two WebSockets per member, plus the wake channel's HTTP side traffic

- **Evidence.** Every mesh size: 2 held sockets per member (`log/signals` and
  `publication-ready`; 2.08 at 12). Each page open makes 3 `log/signals` upgrades on a cold load.
- **Fix.** Carry publication and agent-roster notices on the log's signals socket (one
  hibernating socket per page, the target architecture); reconnect it, don't re-upgrade.
- **Gain.** Half the held sockets and one upgrade (one object request) less per open.

### 8. Desktop: warm reloads re-upload content and redial everyone; private shells talk to the host

- **Evidence** (`desktop-int`: 3 fresh devices, 5 commands each, load 5-10; per-step routes are
  per-sample averages). A visitor's private desktop is interactive in 0.20 s (p90 0.45 s) and
  session-ready in 2.5 s. "Sign in" to shared write: 2.9 s median, 5.7 s p90, 42 host requests
  (27 `pullAfter`, 15 `sendSignal`). Private shell `echo` round trip 30 ms median (p90 286 ms),
  yet **3.9 `sendSignal` POSTs per private command** (p90 12 host requests). Shared `echo`
  181 ms; a second device sees it in 295 ms; it costs 5 requests (3.3 pulls, 1 `putContent`).
  Shared app window 0.50 s. **Warm reload: interactive in 0.24 s, but session-ready only after
  7.2 s and 121 host requests: 40.7 `sendSignal` (1.16 MB up), 31.3 `pullAfter` and 11.7
  `putContent` (0.26 MB) per reload.** Whole run: 273 `sendSignal` (7.5 MB up, **25 answered 400**), 99 browser
  `putContent` (12.9 MB up, most of it outside the measured steps, during setup and admission),
  396 `pullAfter`.
- **A/B** (`desktop-base` vs `desktop-int`, back to back, load 2.5-10; `npm run bench:compare`;
  with 3 devices the smallest possible p for a step is 0.1, so only the 15-sample echo steps can
  reach significance):

  | Step | base | int | |
  |---|---:|---:|---|
  | warm reload: session-ready / host requests | 1551 ms / 16 | 7199 ms / 121 | 4.6x slower, 7.6x requests (p 0.1, 3/3 runs worse) |
  | warm reload: `sendSignal` / `putContent` per reload | 2.0 / 1.0 | 40.7 / 11.7 | |
  | private `echo`: host requests (median / p90) | 0 / 0 | 2 / 12 | p 0.011 |
  | shared `echo`: step / round trip | 130 / 80 ms | 226 / 181 ms | step worse, p 0.007 |
  | shared `echo` seen by the other device | 3054 ms, 37.5 requests | 295 ms, 6.5 requests | 10x faster (n 2) |
  | sign in to shared write | 2.6 s, 32 requests | 2.9 s, 42 requests | n.s. |
  | cold load interactive / session-ready | 0.22 / 2.36 s | 0.20 / 2.53 s | n.s. |

- **Why.** Content: `LogSession.publishContent` skips only what `#hostHolds` says this session
  already sent (`log-session.ts:1172`). Every reopened session therefore uploads again content the
  host already holds: 11.7 requests per warm reload. Rendezvous: the reload dials every online
  device (finding 3), and the private shell's commands trigger rendezvous too (presence or
  group signals as the window changes). The 400s are `SIGNAL_UNAUTHORIZED`: the rerun with
  refusal bodies (9dff78c6, desktop-int-qw) found 24 of 259, all in "cold load" (4 per visitor)
  and "sign in to shared" (before the admission lands). A device that is not a reader yet
  signs, sends and is refused rendezvous frames, at about 27 KB and 2 signatures each. It
  should not signal until its admission is visible to it.
- **Fix.** Ask the host which hashes it lacks before uploading: one request returning the missing
  set, or `putContent` answering "held" from the hash before the body is sent. Persist
  `#hostHolds` with the device's store so a reopen does not start empty. Findings 3 and 5 cover
  rendezvous and log open. A private shell should send nothing to the host: make that the desktop
  budget's target (`budgets.desktop`, `local echo.hostRequests`, now 4).
- **Gain.** Per warm reload: 12 `putContent` requests, and most of the 40 rendezvous POSTs
  (1.2 MB up, 80 signatures). Warm session-ready should move from 7.2 s towards the 0.24 s
  interactive mark.

### 9. Chronolog OS (in-process; chronolog-os `docs/PERFORMANCE.md`)

Measured with `scripts/bench-os.mjs` at load 18-50 (all wall times under load):

| Operation | Wall | Notes |
|---|---:|---|
| createOs cold / warm | 1808 / 156 ms | 6 signatures, 7.8 MB hashed, 4.6 MB decoded cold |
| first prompt | 1510 ms | |
| echo / ls / pipeline | 97 / 102 / 99 ms | 1 signature each (unused) |
| shell write | 683 ms | 4-5 signatures |
| install jq (first run) | 1891 ms (1197 ms) | |
| window open / keystroke with 10 windows | 688 / 941 ms | |
| RISC-V hot loop wasm / interp / JIT (Sv39, one pinned core, load ~30) | 27-42 / 74-85 / 471-520 MIPS | |
| Linux boot wasm / interp / JIT | 33-45 / 26-38 / 29-39 s | JIT compile 4-5.7 s cancels its gain |

RISC-V JIT after chronolog-os d0c5082 (perf-harness a67a408, 4 cores, load 19-24; medians, MIPS):

| Loop | wasm | interp | JIT before d0c5082 | JIT after |
|---|---:|---:|---:|---:|
| S-mode, Sv39 | 105 | 176 | 1384 | 1100 (same 50.08 M JIT insns: noise) |
| M-mode, load/store in a cold exit block | 121 | 254 | 192 (0 JIT insns) | **3777** (50.0 M JIT insns) |
| M-mode, load/store in the hot block | 91 | 142 | 132 (interpreted) | 135 (still interpreted) |
| S-mode, paging off | 97 | 152 | 91 (9.1 M bails) | 85 (9.1 M bails) |

The fix is real for the loop shape it targets; an M-mode loop that touches memory in its hot
block, and bare S-mode, still fall back to the interpreter (the JIT refuses M-mode regions with
RAM accesses and leaves JIT code on every bare S-mode load/store). Linux boot after the fix:
interp 10.0 s, JIT 11.4 s (452 compiles, 1.74 s compiling). `--check` now fails if the JIT retires
0 instructions on the fixed shape (verified against the 1aa787f jet).

1. **ML-DSA signing dominates OS commands** (~40 ms per sign under load). A read-only
   `simulate` signs a fact nobody uses; a write signs 4-5 times (attest, then sign again; a
   `put_content` signed request). Fix: unsigned simulation, sign once after attestation, session
   MAC for host requests (Track P). Gain 40-55 % of read-only command time.
2. **A committed command blocks on `app.sync()`** (`os-browser.mjs:369`, `os.mjs:154`,
   `proc-tree.mjs:447` per keystroke): 234 of 361 ms. Fix: return on the local fold, sync in the
   background (the no-finality-waits rule applied to sync). Gain ~65 % per committed command.
3. **Each keystroke checkpoints the whole linear memory and re-hashes the 299 KB program.** Fix:
   dirty-page checkpoints in the page tree; hash the program once per image.
4. **Keystroke work grows with open windows** (one `procs` topic, ~8 KB per process, a 3.9 KB hex
   owner key per entry). Fix: a topic per window, capped step history, key digests.
5. **Cold createOs deflates the 1.26 MB shell** (`encodeCasBody` level 6, 948 ms). Fix: ship it
   pre-compressed or store level 1.
6. **First-run metering instrumentation** of each package. Fix: persist the instrumented bytes,
   enable the native cache by default.
7. **RISC-V JIT compile cost** on boot (1.74 s of 11.4 s) and no JIT for M-mode blocks that touch
   RAM or for bare S-mode memory access. Fix: persistent compiled-code cache, tiered compilation
   (interpret first, compile blocks that stay hot), compile RAM access in M-mode and bare S-mode
   with an identity translation.

### 10. Chronolog core (chronolog `docs/PERFORMANCE.md`, branch `perf-harness`)

Fixed there with tests and before/after counters: the service no longer refolds the whole
authority twice per authority fact, and replicas extend their authority view instead of refolding
(admission at 50 members: 164.5 -> 3 verification requests, 3.88 MB -> 285 KB hashed); signal and
presence frames are no longer re-forwarded inside a full mesh (6 members idle: 150 -> 30 link
frames per member-minute); a device waiting for a group key no longer re-downloads the locked
domain every sync (the repeated 127 KB `pullAfter` in the Tendriller cold join; 5 syncs: 15 -> 11
pulls, 76.7 -> 16.1 KB). Open there: frames still flood a 12-member partial mesh (210 frames per
member-minute idle); every signed request costs a signature and 5.3 KB; repeated verification of
the same fact on one device; relay-only presence is up to 10 s late; the authority root is
rehashed whole on each change.

### 11. Signatures per operation (for Track P; no signing code changed)

| Operation | Signs | Verifies | Bytes added |
|---|---:|---:|---|
| Relayed signal or ICE candidate (int browser) | 2 (frame + carrier request) | 1 service + 1 per receiver | ~27 KB per POST |
| Author a public / private fact | 1 / 2 (fact, envelope) | | |
| Any signed host request (private pull, lockbox fetch, presence check, signal poll, content put) | 1 | 1 service | ~5.3 KB (3,309 B signature + 1,952 B key, base64 JSON) |
| Receive a fact over a link (receiver still pulls) | 3.25 | 4.75 | |
| OS read-only command / write | 1 (unused) / 4-5 | | |
| Warm reload, notes page (int) | ~34 (17 signal POSTs) | 105 | |

Per-call-site tables: chronolog `docs/PERFORMANCE.md` "Signature profile for Track P". The
public counter `mldsa65.sign` misses `signMLDSA65Sync` (the path every fact, frame and request
uses); add a counter there.

### 12. Diagnostics gaps

- The tab's peer fact counters (`peers.list()`) read 0 on some members even when links carried
  every write; the mesh bench records them but does not trust them.
- R2 reads, D1 statements and alarms are invisible to the bench: propose a `Server-Timing`
  entry per request (`r2;desc=reads`, `d1;desc=rows`) so the cost model can price them.
- The object's own pushes were invisible to the cost model until e3758a6d; Worker -> object calls
  are still inferred from push bursts, not observed.

## Quick wins made here (tendriller `perf-harness`)

| Commit | Change | Before -> after | Test |
|---|---|---|---|
| 64955482 | Desktop file writes and removes (`os-bridge.mjs` `file.write`, `remove`) resolve on the local fold; `{settle: true}` still waits | every file save waited for the notary's anchor (never, with no notary) -> resolves when the local fold accepts it; finality debt 16 -> 14 call sites | `os-bridge-and-view.test.mjs` "file writes and removes resolve on the local fold": the operation never finalizes, `finalized()` is not called; settle still waits |
| 21aba284 | A shared app's window (`submitProcessWindow`: launch, fork, share) opens on `materialized()` | opening a shared app waited for finality (hung with no notary) -> opens on the local fold; debt 14 -> 13 | `os-bridge-and-view.test.mjs` "... never waits for finality": fails with the old `await ref.finalized()` (pending promise), passes after; refusals still reject |

Chronolog (`~/chronolog-worktrees/perf`, `perf-harness`; none in Tendriller's pin yet):

| Commit | Change | Before -> after | Test |
|---|---|---|---|
| 48a973ba | The mesh answers a held peer's hello once per hold (finding 1) | 3 unlinkable members: 1,200-1,300 -> 54 rendezvous signals in 20 s | `log-peer-mesh-unlinkable.test.ts`; hand-applied mutation brings back 1,216 |
| 3ab2fc7b | A domain waiting for a key asks for the key, not the same page again | 5 syncs: 15 -> 11 pulls, 76.7 -> 16.1 KB | `log-session-robustness.test.ts` |
| ed99ca29 | Signals are not forwarded inside a full mesh | 6 members idle: 150 -> 30 frames per member-minute | `log-signals.test.ts` |
| 20925f62, 0df64bed | Authority folds extend instead of refolding | admission at 50 members: 164.5 -> 3 verifications, 3.88 MB -> 285 KB hashed | `log-service.test.ts`, `log-authority-view.test.ts` |

Bench fix: 68874ce9 caps the large-page fixture's notes at the notes app's 2,000-character
`putNote` limit. Before it, every `--scenarios large` run failed in setup (498 of 2,000 ops
refused, `schema:max_length`).

Neither Tendriller change is in the int `dist` the A/B measured. Rebuilt with both
(desktop-int-qw, load 4-6, against desktop-int): shared app window 496 -> 539 ms, warm reload
7.2 -> 7.6 s, no significant change. That is expected: the bench page runs the debounced notary,
which finalizes within the step. These changes matter where no notary or anchor quorum
finalizes. There the old code never resolved, and the unit tests show that (the window and the
file save resolve on the local fold, and `finalized()` is never called). n2 is the build to
measure them on. The harness
fixes found on the way (cost model ignoring pushes, mesh overlay expectation) are in "Harness
extensions".

## Not measured, and how to finish

- **Disk full.** From about 23:05 to 23:18 the machine's only filesystem had 0.6-0.7 GB free of
  926 GB (not this track's files). The first profiled int run failed in setup (`SQLITE_FULL`)
  and was repeated (ab-int-2b). The queued runs went behind a 5 GB free-space gate and all ran
  afterwards.
- **Source-level profile names.** The page worker bundle is minified, so profiles name
  categories and functions (`reduce`, `decode`, `sign`), not source lines.
- **The chronolog mesh fix in the browser.** 48a973ba is measured in-process only. The browser
  numbers need a Tendriller pin bump; then rerun `mesh.mjs --no-links`.
- **Chronolog checks ran on Node 22** (the agent's environment), not Node 24. The `peers`
  mutation group could not run as a whole: a pre-existing entry's find string is ambiguous since
  13e216d9. The new mutation was applied by hand.
- **Desktop and large runs have 2-3 samples per step,** so their p-values cannot go below 0.1.
  Their counts (requests, signatures, reducer calls) are the evidence.
- **`chronolog-no-notary` (n2).** Not ready during this session. Run the same commands with
  `--root ~/tendriller-n2`; with no notary, `bench:finality` must stay at or below 13 and the
  desktop `shared app window` and file saves must complete (they hung before 64955482/21aba284).
- **Gate status today.** `bench:gate` on ab-int-1 fails 3 counter budgets: warm
  `mldsa65.verify` 124 / 90 and fresh-large `mldsa65.verify` 646 / 387 and `mldsa65.memo` 130 / 113
  (maxima over runs),
  the cost of finding 3; on the quiet pair it fails warm `mldsa65.verify` 114 / 90 and cold
  `cbor.decode` 165 / 164. The budgets were left as they are: the gate is right. On base the
  finality guard fails the three waits fixed here (base still has them).
- Wall times are all from a loaded machine; budgets for times stay report-only until a quiet
  baseline exists.

