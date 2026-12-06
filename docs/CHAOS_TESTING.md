# Chaos testing

`npm run test:chaos` is seeded monkey testing of the first-app workspace. It uses
the same packed host as [`test:first-app`](DEVELOPMENT.md#onboarding-as-a-public-surface)
and the same downloaded kit. On top of that it runs one agent program, several notes
pages and several real Chromium profiles. A seeded random sequence of actions kills,
pauses and restarts actors, takes them offline, reloads them and republishes. Safety
invariants are checked after every action. Liveness is checked at periodic *heal*
phases.

The same runner also does **stress** testing (`npm run test:stress`): sustained concurrent
load from many participants, with latency percentiles, host request volume and agent
memory in the report. See [Stress and performance under chaos](#stress-and-performance-under-chaos).

Chaos testing finds bugs. It does not qualify anything: a passing seed covers only
that seed's sequence. Gates and their claims are listed in
[browser and integration qualification](E2E_TESTING.md).

## Run it

Build artifacts from a clean, committed checkout, as for `test:first-app`:

```sh
npm ci && npm run build:artifacts && npm run release:artifacts && npm --prefix tools ci
npm run test:chaos -- --seed 1234 --steps 80
```

Release composition refuses a dirty checkout. When the checkout has uncommitted work (for
example several agents share it), build the artifacts from a clean snapshot of the working
tree instead and point the harness at it. Nothing is committed in the checkout:

```sh
npm run artifacts:snapshot -- --out /tmp/tendriller-artifacts     # reused while the tree is unchanged
npm run test:chaos -- --artifact-root /tmp/tendriller-artifacts --seed 1234
```

The seed is always printed, both first and last. Ctrl-C or SIGTERM closes the world (agent
program, browsers, host) and removes the work directory before exiting: orphaned actors keep the
fixture's page identities and would deliver their work into the next run's host. Without `--seed`, a random 32-bit seed is drawn.

| Option | Meaning |
| --- | --- |
| `--seed N` | 32-bit seed (decimal or `0x…`). The same seed and configuration produce the same action sequence |
| `--steps N` / `--duration 10m` | Number of chaos actions (default 60), or a wall-clock bound (`ms`, `s`, `m`, `h`) |
| `--browsers N` | Maximum number of browser profiles. One is enrolled first; `browser.enroll` adds the rest (default 3) |
| `--pages N` | Number of notes pages in the workspace, 1–4 (default 2) |
| `--transport direct\|relay` | Real RTC, or RTC disabled in the browser so the relay fallback carries application traffic |
| `--heal-every N`, `--heal-deadline 120s` | Heal phase frequency and liveness deadline |
| `--first-app-archive PATH` | Kit to test (default `dist/tendriller-first-app-VERSION.tgz`, which must match `dist/manifest.json`) |
| `--report PATH` | Report file (default `.results/chaos/chaos-SEED.json`). Evidence goes in the sibling directory of the same name |
| `--replay REPORT.json` | Re-run exactly the action log of an earlier report |
| `--shrink [--shrink-budget 40] [--shrink-attempts 1]` | After a failure, delta-debug the action log to a minimal sequence that still fails. For a timing-dependent failure, `--shrink-attempts N` counts a candidate as failing if any of N runs fails |
| `--network` | Add packet-fault actions from the [Docker network lab](../test/e2e/network-qualification/faults.mjs). They are only available inside that lab's container; elsewhere the run prints that they are disabled and records the limit |
| `--preset chaos\|navigation\|membership\|network\|stress\|tabs\|slow\|media\|features\|history\|keys\|open\|hosted\|forks` | Action weights. `chaos` (default) is the registry as defined; `navigation` adds same-document card navigation among drafts, reloads and publications; `membership` favours people joining, being approved and removed; `network` favours traffic shaping, dropped sockets and clock skew; `stress` is sustained concurrent load without kills, pauses or restarts; `tabs` opens and closes many tabs per profile (`tabChurn`); `slow` adds operations whose reducer call runs for seconds (see [Slow reducer preset](#slow-reducer-preset)); `media` and `features` add a call page (see [Media and feature presets](#media-and-feature-presets)); `history`, `keys`, `open`, `hosted` and `forks` exercise checkpoints, key rotation, open-write pages, hosted MCP and forks (see [History, open-write, hosted MCP and fork presets](#history-open-write-hosted-mcp-and-fork-presets)) |
| `--no-accounts`, `--no-shaping`, `--no-skew` | Leave out the other-account actions, the front-Worker traffic shaping actions, or agent clock skew (all on by default) |
| `--rate-limit N` | Raise the host's rate limits to at least N (stress runs with many participants) |
| `--artifact-root DIR` | Take `dist/` and `package.json` from a clean artifact build (`npm run artifacts:snapshot`) |
| `--no-host-restart`, `--keep-going` | Leave out the host restart action. Keep going after the first violation (the default stops) |
| `--fixture DIR`, `--keep`, `--port 8791` | Reuse a prepared setup directory, keep work directories, and choose the host port (8791 by default, so a concurrent `test:first-app` on 8790 is unaffected) |
| `--headed`, `--no-trace` | Show the browsers, or skip Playwright tracing |
| `--inject-fault offline-then-draft` | **Test only.** Adds a deliberate fake failure so you can watch the shrinker work. It never indicates a product problem |

Setup runs once into a *fixture* directory. It installs the kit, registers the agent,
creates, initializes and builds the pages, publishes v1 of each and signs the owner in.
After that the agent and host are stopped. Every run, replay and shrink trial starts from
a fresh copy of the fixture, with fresh browser profiles. Pass `--fixture DIR` to reuse
one fixture across several invocations.

## What runs

Actions are sequential. Each one is drawn by weight from those whose preconditions hold
against a model of the world. Its random choices are recorded as explicit parameters.

| Area | Actions |
| --- | --- |
| Browsers | `browser.enroll` (a new persistent profile, enrolled by the running agent program), `addNote` (plain, unicode, emoji/ZWJ, markup, multiline, surrounding whitespace, exactly 2,000 UTF-16 units, over-length), `draftReload`, `detailNavigation` (card open/Escape preserve the document, URL and draft), `reload`, `reopenTab`, `secondTab`, `closeTab`, `tabChurn` (1-4 new tabs of one profile at once, some closed while booting, some existing tabs closed, some left hidden; `tabs` preset only), `navigate` (to the workspace's other page, enrolling there first if needed), `offline`/`online` (`context.setOffline`), `closeProfile`/`reopenProfile` |
| Agent program | `agent.command` (native `addNote` through a separate attach CLI), `agent.kill` (SIGKILL), `agent.stop` (SIGTERM), `agent.start`, `agent.pause`/`agent.resume` (SIGSTOP/SIGCONT) |
| Races | `race.saveKill`: Save in a browser, and 0–400 ms later SIGKILL the agent program while the apply is in flight |
| Publication | `publish`: a new signed UI version, marked `<!-- chaos-ui-vN -->`, while tabs are open |
| People | `guest.join`: a new profile signed in as `friend@example.test` opens an email-bound host guest link (created by the agent program, which manages page links). It then waits for approval. Or, instead, it opens only the invite link that an owner tab's invite form creates (`<service>/invite/<page>/<invite>#invite=<secret>`): the host opens the page to that account and an online member admits the device automatically. Or a profile signed in as `stranger@example.test` opens the owner's link or the friend's guest link and must be turned away. `guest.approve`: an owner tab lets a waiting friend device in, with the "Approve this device" button or by opening the device's `#admit=<key>` code (the QR path) and confirming. `guest.remove`: an owner tab removes an approved friend device ("Remove device", rotating the page key); the friend's tab stays open. `revoked.write`: that removed tab tries to save |
| Concurrency | `browser.burst`: 2–4 tabs, and half the time the agent program, save at the same moment |
| Host and network | `host.restart` (dispose and reopen Miniflare on the same storage); `net.shape` (front-Worker shaping, one of `slow`: latency and jitter, `flaky`: a share of requests answered 503, optionally only sync or discovery routes, `truncating`: response bodies cut short, `hostile`: all of these); `net.clear`; `net.dropSockets` (close every forwarded WebSocket); `net.fault`/`net.restore` (packet faults, with `--network` in the lab only); `wait` |
| Clocks | `agent.skew`: restart the agent program with its wall clock 2–90 s fast or slow (or back to true time). Its signed operations carry the skewed author timestamps |
| `heal` | Every `--heal-every` actions and at the end. Restores every actor, reopens tabs for undelivered browser work, then checks liveness |

Every world has three synthetic accounts: the fixture owner (the page owner; its devices are
admitted automatically), a friend and a stranger. Membership decisions (invites, approvals,
removals) come from an administrator device, as for a person: an online owner-account tab on that
page, chosen when the action is planned. The agent program is a writer on these pages (the
owner's browser created them), so it only creates host guest links. A waiting guest's tab is not a *live* tab:
it takes no notes, reloads or navigation until it is approved. A friend navigates only between
pages it was approved on. Heal completes approvals and invites that did not finish (for example because the
guest was offline), using the harness owner profile, and never reopens a page for a device that was removed from it.

Traffic shaping happens in the shared front Worker (`scripts/harness/front-worker.mjs`, also used
by `npm run bench`). It shapes HTTP requests and WebSocket messages between browsers or the
agent program and the host. It does not touch direct peer-to-peer RTC traffic; packet-level
faults remain the Docker lab's job. Its random draws are seeded, but which request draws which
number depends on timing, so shaping is reproducible in kind and rate, not request by request. The front
Worker also attributes peer routes to their participant (`peer`, a peer-id prefix) and records
every WebSocket close (side, code, reason, lifetime) at `/__bench/sockets/closes`, which is how
reconnect churn shows up (`hostControl(service).socketCloses()`).

Navigation-type actions (reload, new tab, navigate) only pick online profiles: page
code is not saved for offline use by default, so an offline navigation is expected to
fail. `addNote` picks any tab, including offline ones and tabs whose agent program is
stopped or paused, because saving is local-first.

## Invariants

Safety is checked after every action, in every open tab's rendered notes and in the
agent's `query notes` for every page:

- `unique-operation-ids`, `single-application-per-intent`: no operation ID, and no
  note token, appears twice in a view.
- `known-authors`, `author-matches-submitter`: every row's author is the agent device
  or an enrolled browser device, and the agent attributes each note to the device that
  submitted it.
- `page-isolation`, `text-integrity`: a note never appears on another page, and its
  text round-trips exactly (after the template's own `trim()`).
- `applied-never-disappears`: an operation ID seen once in the agent query stays in
  every later agent query.
- `no-page-errors`: no uncaught page error, unhandled rejection or crash. Console
  errors are reported separately (`messages.consoleErrors`), and known benign messages
  from deliberate offline or restart are counted under an allowlist
  (`DEFAULT_CONSOLE_ALLOWLIST` in `test/chaos/invariants.mjs`).
- `draft-survives-reload`, `agent-restarts`: checked by the actions themselves.
- `agent-stays-up`: the agent program never exits unless the harness stopped it. The
  violation carries the end of its stderr; heal then starts it again.
- `revoked-writes-refused`: a save made by a removed device after its removal appears in
  no member view (agent query or member tab). Canonical order is by author timestamp, so
  "after" means more than the agent's clock skew plus a 10 s delivery margin past the
  removal. Saves of that device that were not yet seen applied when it was removed may be
  ordered on either side, so they become *uncertain*: neither required nor forbidden.

Liveness is checked at each heal: the agent is running, every profile is open and online,
and no packet fault is active. Within `--heal-deadline`:

- `converges`: every note the model recorded as saved is in the agent query and in every
  open tab of its page. A browser note counts as saved once `#operation-status` names the
  attempt's own operation ID and reports `Stored locally: yes` (durable local storage of
  the signed proposal; no peer, agent or history-admission signer is required). Other text alone is not
  trusted, and uncertain attempts are reported and not required. A browser delivers a
  page's saved operations only while that page is open in one of its tabs. So before checking, heal reopens a tab for every (profile,
  page) that holds a submitted browser operation not yet seen applied and has no tab
  there. The reopened tabs are recorded in the heal entry (`params.reopen`,
  `result.reopenedTabs`), and those operations are then required like any other.
  `convergence[].parkedNotes` lists any that still had no tab (normally empty).
- `not-stuck-connecting` (the violation's `recoversOnReload` reloads each stuck tab once and
  records whether it then recovers, telling "no automatic recovery" apart from "broken
  across reloads"): every tab reports authoring ready (`#connection-status[data-ready=author]`)
  and a current snapshot (`#count[data-snapshot]` with `data-current=true`), with no view error, and
  a connected peer (`#connection-status[data-peers]` ≥ 1). Every tab
  networks for itself ([multi-tab](MULTI_TAB.md)), so every tab must be connected.
- `live-update`: every tab with no typed draft shows the latest confirmed publication.
- `persists-across-reload`: after every tab reloads, all saved notes are still shown.
- `invite-admits` (checked by `guest.join`): a friend device presenting a valid on-log email
  invite is admitted by an online member without anyone approving it, within 90 s, unless
  traffic shaping is active.
- `admission-completes`: every approval has completed (heal retries unfinished ones first).
- `same-snapshot`: every member tab of a page renders the same snapshot digest (after a
  15 s settle).
- `history-current`: the page's first-sync history (`session.status.history`, which the notes
  template writes to `#empty[data-state]`) is never `current` on a tab still awaiting
  admission (checked every step). At heal, with the host reachable and writes quiet, every
  admitted tab reaches `current` within 30 s.
- `removal-wipes-device`: at heal, every open tab of a removed device on the page it was removed
  from ends with no `chronolog*` IndexedDB database, no non-empty Cache Storage cache, no `chronolog:` or
  `tendril:` localStorage key (the storage-notice flag excepted) and no Service Worker for that
  page's origin, within 30 s.
  Each removal is also timed in the background from the moment the admin's removal applies
  (polled every 50 ms through one DevTools session per tab): `removal.closed` (the removed tab's `tendril.local.closed` or its
  removal page) and `removal.wipe` (the origin empty). `report.removals[]` keeps the removed
  tab's timeline and console for that window; `removal.wipeAtHeal` is the heal-time fallback.
  Target: `removal.wipe` about 1.5 s after the removal push arrives (two prompt confirming control syncs).
- `no-false-empty`: a tab never shows the empty state ("No notes yet") while its page held a
  live note applied by the agent at least 10 s before the tab's last navigation (checked every
  step; notes are never deleted in chaos, so one applied note means the page has a live record).
- `stranger-never-admitted`, `removed-stays-removed`: the host turns a stranger away before
  any application code runs (checked when it opens a link), and the page's member list
  (`page devices`) never contains a stranger's device or a removed device.
- `revoked-cannot-read`: a removed device's still-open tab never shows a note someone else
  saved after the removal (same margin as above).

The convergence time is recorded for each heal (`convergence[]`, and
`summary.convergeMs`).

## Stress and performance under chaos

Every run records latency samples: each successful action's duration (`action.<name>`), the
time from Save to "Stored locally" (`save.stored`), native commands (`native.command`),
approvals and approval-to-ready (`admission.approve`, `admission.approveToReady`), removals and
heal convergence (`heal.converge`). Each heal also records the host requests since the
previous heal (total, per minute, top routes, injected faults) and the agent program's resident
memory. The report holds them as:

- `metrics`: count, p50, p95, max and mean per sample name;
- `budgets`: soft p95 budgets (`LATENCY_BUDGETS` in `test/chaos/report.mjs`). They are printed
  when exceeded but never fail a run: chaos timings include injected faults and a shared CPU;
- `host` and `resources`: request volume per heal and memory over time;
- `scenarios`: the samples in the `npm run bench` result shape, one run per observation, so
  `npm run bench:compare -- a.json b.json` compares two chaos or stress reports (Mann-Whitney U).
  Pass comma-separated files on either side to pool several seeds.

`npm run test:stress` runs the `stress` preset: up to 8 browser profiles across two pages
(owner devices and approved friends), 10 minutes, raised rate limits, `--keep-going`. Its
invariants are the same as chaos; its use is the latency, request and memory picture under
sustained concurrent load, compared across commits. The bench (`npm run bench`) stays the
place for comparable fault-free numbers on a quiet machine: shared setup, front Worker and
comparison, separate run modes.

## Slow reducer preset

`--preset slow` exercises long reducer calls. On first use per page, `reducer.slow` installs a
`slow` topic: the agent program places the module bytes (`reducers publish @chaos/slow`; it is only
a writer, so its own `$reducers` op is refused), then an administrator tab binds the topic with its
own metered budget of 40,000 fuel ticks. Then a tab saves an operation on it whose single call burns
60-90% of that budget, 6-10 seconds of QuickJS on every device that replays it (each tab's
reducer worker and the agent program's). While the devices replay it the action probes every open
tab twice a second (a `readView`, a save of a spin-0 call on the slow page's tabs, the connection
status) and the agent program every 1.5 s (its attach CLI `status`), and reports
`responsive-during-long-reducer` when a tab takes over 5 s to answer or save, a tab that was
connected stays disconnected for three probes, or the agent takes over 10 s. Convergence of the
slow topic is covered by the heal invariants (`same-snapshot`). Weight 0 elsewhere, so other
presets plan what they planned before.

## Media and feature presets

`--preset media` and `--preset features` need a fixture with a media page: a fresh `--fixture`
directory is prepared with one `call` template page beside the notes pages, and every profile is
launched with Chromium's fake camera, microphone and screen capture. Media actions
(`media.*`, `viewer.*` in `test/chaos/actions.mjs`) weigh 0 in the registry, so the other presets
plan exactly what they planned before. `media` makes participants open the call, join under the
name `chaos-<profile>`, toggle camera, microphone and screen share, reload, close and leave, under
dropped sockets, offline spells, shaping, agent kills and host restarts. One call tab in five
cannot create `RTCPeerConnection`s (a strict-NAT stand-in: there is no TURN/SFU locally), so the
relay path is exercised too. At each heal every call tab is observed (`test/chaos/media.mjs`): a
tile counts as receiving media only if frames of the stream it shows are actually rendered
(`requestVideoFrameCallback` on a probe fed the tile's own `MediaStream`), its brightness tells a
live camera from a disabled one, and inbound audio packets and energy come from the receivers of
that stream. The invariants (`call-*`, `participants-visible`, `media-flows`, `camera-state-shown`,
`mute-state-shown`, `muted-is-silent`, `screen-share-delivered`, `relay-honest`, `left-disappears`)
are checked by `checkCallViews` in `test/chaos/invariants.mjs`. `features` mixes read-only
invitees (`viewer.join` creates a "Can read" invite in an owner tab; `viewer.write` tries Save, and
when the page refuses, submits through the page's application backend like a modified client;
`viewer-never-writes`, `viewer-reads`) with a lighter call workload and the usual faults.
`media.invite`, `media.remove` and `media.revokedJoin` exist but no preset weights them: they act
through the CLI, and the agent program is only a writer on the page. In the page itself, an
administrator tab invites, approves and removes devices in the call page's *Devices and access*
panel (the shared devices view).

## History, open-write, hosted MCP and fork presets

These presets weigh actions that are 0 everywhere else, so the other presets plan what they planned
before. Their pure parts (actions, invariant checks) are in `test/chaos/*-actions.mjs`, their
executors and heal checks in `history.mjs`, `open.mjs`, `hosted.mjs` and `forks.mjs`, with unit tests
in `features.test.mjs`. Nothing forces sealing or archiving: the actions write enough history for the
product's own triggers and observe the host's history head (`_tendril/history/head`, decoded from
sync-v3 CBOR by `readHistoryManifest`).

- `--preset history` (pass `--browsers 6`): `history.fill` (the agent saves 16-40 notes in one
  `command-batch`, enough for an administrator tab's checkpoint writer to seal a snapshot), `history.seal`
  (waits until the head names a newer snapshot and records the archived segments; every 12 s the agent saves a
  small note, because a writer whose random delay ran out in a quiet spell writes after the next completed sync),
  `history.join` (a
  brand-new owner browser joins, preferably after a snapshot exists, with every page request recorded),
  `history.lateOp` (an agent note stamped 20 s-10 min in the past, never before the fixture admitted the
  agent) and `history.bigState` (a `big` JSON topic whose operations append 256 KiB-3 MiB to its state,
  toward and past the 16 MiB topic state cap, so snapshots grow too; an administrator tab binds the topic,
  as for `reducer.slow`) and `release.recover` (`publication-recover` of an older UI release, pruned by the
  host or not, beside the more frequent `publish`). Invariants:
  `checkpoint-boot-converges`, `checkpoint-boot-no-covered-download` (a device that adopted a trusted
  snapshot never fetches a covered history segment), `checkpoint-boot-survives-reload`,
  `late-earlier-op-converges`, `large-state-converges` and `pruned-release-recovers`. A seal needs an
  administrator device whose own replay holds state and control (a device that adopted the host's control
  bundle never seals), so `history.seal` records the tab's checkpoint spans when nothing is sealed.
- `--preset keys` (pass `--browsers 6`): the membership actions (each removal rotates the page key) mixed
  with `history.fill`, `history.seal` and `history.join`, so devices join after rotations and boot from a
  snapshot, and the host moves pruned lockbox sets into cold `cas` segments (recorded per seal). The
  readers' side is `converges` and the joins' invariants; the removed side is `revoked-cannot-read`,
  `revoked-writes-refused` and `removal-wipes-device`. Pages are created with the default `visible` key
  history: Tendriller has no switch for `from-join`, so "a joiner cannot read pre-join content" is not tested.
- `--preset open`: the fixture gets an agent-created open-write page (`square`: `--authority open`, a
  public log, with a `signed-frontier` history schedule signed by the agent; setup checks that its deploy is
  served and writable to an anonymous visitor). `open.visit` opens its bare origin in a
  browser profile without an account cookie (an anonymous visitor), `open.anonWrite` saves there online or
  offline, `open.memberWrite` saves as the agent, `open.close` closes the history (`admission close`
  then `admission submit`, through a moment 0-20 s ago). An anonymous note stamped at or before the
  frontier that the agent had not applied is *closed*; one it applied between its two reads around the
  close is uncertain. Invariants: `closed-anon-excluded` (a closed note's original operation ID is never
  applied; an explicitly requested new intent may be), and at heal `open-member-writes-kept`, `open-peers-agree` and
  `open-readiness-settles` (each visitor tab's waiting-history and excluded dependency counts are
  recorded).
- `--preset hosted`: the open page plus hosted MCP. `mcp.connect` mints an OAuth grant and token in the
  isolated host (the synthetic client is configured with `applications:read applications:write`; the
  grant's ML-KEM-768 wrap key travels sealed in the token's `wk` claim, as the token endpoint does), seals a
  fresh hosted identity to it and calls `_tendril/mcp/connect` from an owner tab. `mcp.write` (sometimes at
  the same moment as a visitor's Save), `mcp.read` (sometimes with event history) and `open.fill` (64 agent
  notes, toward the host's 256-op archive segments). Invariants: `mcp-reads-consistent`,
  `hosted-cpu-budget-clean` and, at heal, `mcp-converges`. The harness cannot force a mailbox eviction or
  the CPU-budget marker in the packed host; host restarts and archive segments are what it can drive.
- `--preset forks`: `fork.create` (`branches enable` once, `page fork --announce --no-publish` of the open
  page, `branches include` of the child), `fork.edit` (agent notes on a fork, beside parent edits) and
  `fork.merge` (`page merge --dry-run`, then the merge), plus `source.publish` (`source publish --from-dir`
  of the open page's folder with a signed derivation; the served release is re-derived with `derive`).
  Invariants: `fork-bootstrap`, `merge-matches-model`, `served-release-is-derived` and, at heal,
  `fork-converges`.

## Read a report

The report (`format: tendriller-chaos-report-v1`) contains:

- `metrics`, `budgets`, `host`, `resources`, `removals` and `scenarios`: see
  [Stress and performance under chaos](#stress-and-performance-under-chaos).
- `status`, `seed`, `config` and `versions`: harness commit and dirty flag, core source,
  Chronolog source, composition and browser.
- `summary`, then `invariants` (checks and violations per invariant) and `violations`
  (each one with its step and action).
- `actions`: the complete timestamped log. Each entry has `index`, `name`, `params`,
  `at`, `offsetMs`, `durationMs`, `status` and `result` or `error`. `status` is `ok`,
  `error` (the action itself failed, which is reported but is not an invariant),
  `skipped` (its precondition no longer held during a replay) or `skipped-at-runtime`
  (for example, Save was disabled).
- `recoveries`: every operation a tab reported as `Excluded: yes`, or a live view that
  stopped being current, with its step. Ordinary pages use no finality, so exclusion is
  not expected; a convergence failure with a matching entry means the product excluded
  saved work, not that delivery stalled.
- `convergence`, `notes` (each submitted note with its origin, operation ID and status),
  `messages`, and the final `snapshots` of every agent query and tab.
- `evidence`, only when the run fails: per-tab screenshots and states, Playwright traces
  (`npx playwright show-trace FILE`), and the agent program's full stdout and stderr for
  each start (`agent-logs/agent-N.std{out,err}.log`).

To reproduce a failure, use `--replay` with the report. The timing will differ, so a
replay that passes does not show the failure was spurious. Run it a few times. Then use
`--shrink`. A shrink trial counts as reproducing the failure only if it fails the *same*
invariant as the original. The minimal sequence is written as its own replayable report
(`…-minimal.json`).

## Add an action or invariant

1. **Action** (`test/chaos/actions.mjs`, `ACTIONS`): a `weight`, a pure `pre(model)`, a
   `plan(rng, model, context)` that draws every random choice into parameters, and an
   `effect(model, params, result)`. Effects that change the model's structure (which actors
   are running, open, online, where they are, who is a member) must depend only on `params`,
   so a seed's sequence does not depend on timing. Results may only refine expectations (for
   example a note's status). Extend `paramsStillValid` for every parameter that names a
   profile, tab or administrator tab, so replays and shrinking skip entries that no longer fit.
   - A feature that changes the world for everyone (shaping, accounts, skew) gets a model
     config flag (`createModel({ ... })`, set from `scripts/test-chaos.mjs`) checked in `pre`,
     on by default with a `--no-…` switch.
   - Membership and policy decisions come from an administrator device: plan an `admin`
     `{ profile, tab }` from an online owner tab on that page (`adminTabs`/`pickAdmin`) and run
     the decision in that tab's real UI through `withAdminTab` (driver), which falls back to the
     harness owner profile in heal. Drive the UI the way a person would; use the CLI only where
     the agent program legitimately acts (commands, publications, host links).
   - Give the action a weight in each preset where it belongs (`PRESETS`): `membership`,
     `network`, `stress`. A feature-specific preset is fine when the default weights would
     rarely draw the action.
2. **Executor** (`test/chaos/driver.mjs`, `EXECUTORS`, same name): perform it, return a
   JSON-serializable result plus `violations` for anything the action observes directly.
   Record latencies with `sample(runtime, 'area.metric', ms)`; they appear in `metrics`,
   in `budgets` if listed in `LATENCY_BUDGETS`, and in bench-comparable `scenarios`.
3. **Invariant** (`test/chaos/invariants.mjs`): add its name and one-sentence claim to
   `INVARIANTS`, and write the check as a pure function over observations there. Call it from
   the runner (`test/chaos/runner.mjs`): `sweep` (after every action; safety), or heal
   (`membershipAndViews` for checks that need a converged world). Every evaluation calls
   `count(name)`, so an invariant that was never exercised reports `not-checked`, not `passed`.
   State a claim's tolerance explicitly (for example removal checks allow the agent's clock skew
   plus a 10 s delivery margin) and mark ambiguous expectations `uncertain` rather than required.
4. **Heal** restores every actor (faults off, agent running, profiles open and online), then
   completes unfinished admissions, reopens tabs for undelivered work and checks liveness. A
   feature that leaves state heal must undo (an active fault, a pending decision) clears or
   completes it there, and its `effect` on `heal` (in `ACTIONS.heal.effect`) updates the model.
   Heal never reverses a membership or policy decision.
5. **Tests** (`test/chaos/chaos.test.mjs`, run by `npm run test:ci`): preconditions, effects,
   `paramsStillValid`, the pure invariant function, and determinism of a preset-planned run.
   Then run a real seed with the preset that favours the action, from a clean artifact build
   (`npm run artifacts:snapshot`).

## Packet faults in the Docker lab

`--network` actions need the isolated network lab container (`NET_ADMIN`, `TENDRILLER_NETWORK_LAB=1`).
Its runner can start chaos in place of a qualification profile:

```sh
node test/e2e/network-qualification/run.mjs --output NEW_DIR --artifact-root . \
  --node-binary /path/to/static/node --memory-mib 4096 --cpus 2 "--chaos=--seed 7 --steps 40 --browsers 2"
```

The report is written to `NEW_DIR/chaos.json`. The Node binary is mounted into the container, so it
must be a self-contained build (a distribution `node` linked against `libnode.so` cannot start
there). The agent actions need `kill` permission for the agent program inside the container.

## CI

`.github/workflows/chaos.yml` builds artifacts, then runs a matrix of seeds: three random
seeds nightly, or the seeds, step count and transport given to `workflow_dispatch`. Each
seed's report and evidence are uploaded as `chaos-report-SEED`. The workflow is not a
required check.
