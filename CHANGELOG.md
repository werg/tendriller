# Changelog

Tendriller prereleases are identified by their **source checkpoint and release
composition**, as well as their package version. A `source-<full commit SHA>`
release is immutable. Several source releases can carry `0.3.0-rc.17`; installing
packages with that version string alone does not establish compatibility with a
particular host. Use the selected host's advertised `firstApp.release` manifest
and kit, as described in [Build an app](docs/BUILD_AN_APP.md).

## Unreleased

- **Breaking: a declared group is its name's topics (Chronolog 0.12.0).** `"groups": { "journal": { "members": ["owner"] } }`
  holds the topic `journal` and all below it (`journal/drafts`). A group has no `topics` list: rename
  a private topic to stand below its group. A topic's `domain` setting in `domain.ts` is refused too.

- **Network access for a page's sandbox is one setting.** `"sandbox": { "network": "any" }` in `tendril.json`, or
  `tendril os network any` later, lets everybody's programs use the internet; a list (`npm`, `pypi`, `github`, a host,
  `*.example.com`) names the sites, and without either the person who started a program is asked. `tendril exec` and the
  local MCP tool `page_os_exec` run programs with the network now, by that setting or `--network any` / `network: "any"`
  for one command. The Desktop's dialog can allow all sites, and *Network access…* holds both switches. `tendril exec`
  works on any page with an OS, not only a Desktop.

- **Breaking: one question for a program's request to the internet.** The Desktop's dialog names the
  program and the full address. Always allow remembers the site for later requests, including ones
  that send data. Allowed sites are under *Network access…*; sites allowed in the
  settings before are asked about again. `@tendriller/kit/helpers/http-egress` is gone; the gateway
  itself is `@chronolog/wasm-os/http`.

- **Removing a device where several people approve changes.** Home takes back its key for such a page
  at once, so the removed device can do nothing with it, and puts a new one to the page's approvers.
  The removal says it waits for them, and finishes when Home next opens after they approved. Two of your devices
  working on one removal no longer take back each other's Home key.
  Removing a device from a private page no longer fails on a device that started at a checkpoint.
- **Home removes a device from all your pages.** *Remove from Home and all pages* signs a browser out
  of your account, takes it out of Home and off each of your pages, and gives private pages new keys.
  Home lists the pages where that has not worked yet, with the reason and *Try again*, and goes on by
  itself after it was closed. After you come back with a recovery code, it asks for a lost device first.
  A Home recovery code can do everything an owner's device can on Home, managing devices included, so
  that it works when your only device is gone. The same goes for the copy Tendriller keeps if you chose
  *Automatic*.

- **Fix: `npm install` works in a page's sandbox.** Every install failed with `chronolog:invalid_request`.
  Version ranges such as `^2.1` or `typescript@^5` now find their version too. For packages with very
  long version lists `npm` asks `api.npmjs.org`, an address the owner approves like the registry's own.
- **Thirty new pages or agents a minute from one address,** up from five.

- **Fix: an open private page follows a new version.** A private page's app is in its log, and publishing
  it again usually leaves the public shell as it was, so the host had nothing to announce and open tabs
  stayed on the old version until someone reloaded them. They now switch when the new version reaches
  their log, once it is on the device and no draft, hold or call is in the way.
- **Source folders and drive file lists are content lists (Chronolog 0.3.7).** A push is taken only
  once the host holds every folder and file it names, and a file the host lacks is an error that names
  it. Source and drive file lists stored by an earlier version are not read.
  The daily clean-up no longer deletes page content: Chronolog 0.3.7 keeps it.

- **A page's name stays yours for a year after you give it up.** This covers names and verified custom
  domains you clear or change, and those of a page or account you delete. You can take them back at any
  time; others find them not available. A page that passes to another owner of its team keeps its names.

- **Fix: every administrator of a team can name its pages.** For one who isn't the page's owner the
  request answered 404 although the name was saved, or left a name another administrator had chosen.

- **A page's address has one service worker, the host's.** A page's own files can no longer be
  registered as one ([Browser API](docs/BROWSER_API.md#immutable-code-and-offline-use)). Offline use
  and ordinary workers are unchanged.

- **Fix: what we say about who can read a private page.** The front page, Home and the pages
  themselves said that keys never leave your devices, or that Tendriller cannot read a private page.
  That was wrong: by default Tendriller keeps a key, so that a new device of yours opens your pages
  when you sign in, and could therefore read them. The texts now say so, and where to turn it off
  (in Home, for Home itself and for each page). A page that asks for approval of every device never
  had such a key.
- **Fix: what withdrawing deletes.** `tendril page withdraw` said that the content of withdrawn entries
  is deleted. The entries are, but files they named stay stored until the page is deleted.
- **A program's files are saved with the step that wrote them, by the page itself.** Whatever starts or
  continues a program names only the program; its files arrive in the same operation, with the rights of
  whoever signed it, and a drive that refuses one refuses the step. `@tendriller/core/process-writes` is
  gone, and nobody signs the drive's `applyFrom` any more, for shell runs neither. An MCP connection
  limited to some commands runs a program that writes files only with a file-writing command among them
  (`files_not_approved` names the missing one).

- **Fix: publishing a page is no longer refused as reading too much.** Storing and serving a release
  read a whole table once for each file, so two publications of 400 files read 750,000 rows, and the
  second of two updates a minute apart could be refused (`429 read_budget_exhausted`). They now read
  8,000. The storage limits are now set to stop only a client that runs away. The CLI and its MCP
  tools wait and go on when the host asks them to come back within a minute.

- **More page service a day.** Free accounts get 20 million storage rows read and 200,000 written a
  day (from 1 million and 20,000), Pro 100 million and 1 million (from 10 million and 250,000),
  Team 400 million and 4 million (from 50 million and 1 million). A refusal now says when it goes on
  and what you can do.

- **Every page says which changes it refused.** Until now only the Desktop did. A small notice names
  the change and the reason and offers *Send again*, *Copy* and *Dismiss*; a dismissed one stays gone
  in every tab. Agents hear it in their next CLI or MCP answer, and `tendril refusals` and MCP
  `refused_writes` list them. A page can take the telling over (`session.refusedWrites.tell`) and can
  use the notice for its own messages (`@tendriller/core/page-notices`). A page gets this when it is
  next published.

- **Several people approve who is an administrator.** Where access changes need several approvals,
  making someone an administrator, or no longer one, waits for them, like a change of owners. Home
  says what a page's approvals cover and can extend them. Readers and writers are still let in by one
  administrator. `admission.invite` refuses administrator invitations there (`ADMISSION_INVITE_QUORUM`).

- **Removing someone keeps them out until an administrator lets them back in.** One action removes a
  person's devices and roles, with every browser, account sign-in and invitation of theirs. People
  removed are listed in Devices and access, with *Let back in*; also `tendril page let-back-in` and
  MCP `account_let_back_in`. The question before removing says what the page still leaves everyone.

- **A page follows the memberships its organization rules rest on.** A membership counts for 30 days
  after the last sign-in that confirmed it. Once it ends, the host stops serving the page to that
  account, administrators find a notice in Devices and access, and when the membership is back so is
  the access, together with what the person wrote meanwhile.

- **Fix: an open tab stops asking for a page that was deleted.** The host answered 403 or 404, as for
  a page that may come back, so the tab asked again for as long as it was open, and each try for the
  signal stream woke the page's object. The host now says that the page is gone (HTTP 410), without
  waking anything. The tab tells the person in one sentence and stops. What the device holds stays
  readable. A page that failed to load and no longer exists is not tried again either.

- **A text of any length can be pasted into a program.** A program takes about 48 KB of waiting input
  at once, and a longer paste was refused whole. It now goes in pieces, each as soon as there is room,
  with what is typed meanwhile behind it. Ctrl-C drops the rest. In the Desktop and `tendril shell`.

- **A program that computes without end pauses and asks.** After 2,000 steps in a row in which it
  printed nothing, read nothing, waited for nothing and saved no file, its window says so, with the
  time, steps and instructions it took so far, and offers *Keep running* and *Stop*; `tendril shell` takes Enter or Ctrl-C. An endless loop gets there after
  20 minutes to 3 hours; the longest silent work we measured takes about 60 steps.

- **Fix: what a program prints last stays in the shell.** A program that ran for more than one step
  took its output with it when it ended, so an answer printed at the end was never seen.

- **Fix: files that a program in the terminal writes after running for a while are saved.** So are
  those it writes in its first moments, after input, or while it is being ended, in private and shared
  windows, for commands an agent runs, and in `tendril shell`. Until now the program went on as if
  its file were there, and it was nowhere. A program that writes where the person may not write is
  stopped there with the reason. A long program also runs on past 128 steps in its open window, as it
  does with the window closed. The hosted MCP tools that start or signal a process, or send it input,
  don't save its files yet; they now say so.
  `os.job.flushVfs` is gone: it never saved anything, and `os.job`'s own calls now do.

- **Desktop: fewer things on screen, and windows stay where people put them.** A window someone else
  opens never takes the place of one you opened. What you type while a command runs is kept and runs
  after it, and several pasted lines run together. Ctrl+click on a path in a terminal opens it. A member
  can close the windows they opened, on every device.
- **Chronolog 0.3.13: a device that was let in always gets the page's keys,** whoever let it in. After a
  second person's confirmation, or another administrator's, it could wait for a key that nobody sent.
  And what a page stores a second time stays stored.
- **Chronolog OS 0.13.4** goes with it.
- **Chronolog 0.3.9: two devices that renew a page's keys or remove somebody at the same moment both
  succeed.** Everyone gets the right key, and everybody who was removed is out.
- **Chronolog OS 0.13.0: `node` nests calls thousands deep,** then ends with a `RangeError`, as Node does.
- **Chronolog OS 0.12.0: packages are built inside the sandbox.** `pkg build` makes a package from its
  Nix recipe on the page itself. Commands have processes as POSIX programs expect them, `node` has the
  modules a build uses, `npm` follows a lock file, Python has `sqlite3`, `asyncio` and `subprocess`,
  and `make` is GNU make. A member's run may use ten times as much fuel as a visitor's.
- **Fix: a program goes on after a step that was lost or refused.** In a browser it stood still until
  the page was loaded again.
- **Fix: an administrator's confirmation of an owner's new device is no longer lost.** Until an owner has
  confirmed it, the administrator reads that; a confirmation that fails says why and can be repeated.
- **Chronolog 0.3.8: a command that writes many files keeps them, and what a closed tab had not sent is
  sent by another open tab.** Programs whose calls nest deeply can run, and a program run again starts
  from memory.
- **Chronolog 0.3.7: programs that ask the page often are faster, and large files with holes work.** A
  command that looks through many topics takes about a tenth of the time. A file made larger without
  being written takes no room, on every device. What a device wrote offline is still there after it
  has been away for a long time. A write somebody took back stays out.

- **Chronolog 0.3.6: more programs end with a recorded outcome, and long output is kept.** A process
  that has printed more than its page keeps shows the end of it and how much there was. In the
  Desktop a step that can't run is reported once instead of being tried again every second, and a
  page's setup also brings its process tree up to date.

- **Fix: a new device shows every write.** When the page's saved state for its access rules was newer
  than the one for its content (Chronolog 0.2.5 to 0.3.4), a device that opened the page for the first
  time left out the writes made between the two, and an administrator's device could then save that
  incomplete state for others. With Chronolog 0.3.5 devices judge those writes by the rights of their
  time, and an owner's or administrator's device that holds the page's history replaces a wrong saved
  state by itself when it opens the page. Nothing was removed from any page's log. Opening a page also
  costs the same however long it has been written to.

- **Fix: a hosted page becomes final while people keep writing to it.** Nothing on a page turned
  final as long as writes came less than 5 minutes apart, so it published no checkpoint either. No
  data was lost. With Chronolog 0.3.4 the host signs behind each write, and the page's object wakes
  when Chronolog says the next signature is owed.

- **Breaking: a revision no longer has `basis`.** For Chronolog 0.2.10, the application contract's
  revision carries `evidence` (a digest of what each domain's state rests on), and so does a
  serverless operation's `materialized.revision`. Whether this device's own writes still wait for
  the service is `status.pendingOperations`. Hub tool views load from the current fold only when
  no write waits; otherwise from the final prefix.

- Online workspace kit upgrades require a signed channel entry. Staging and production
  deployments require separate quorum cuts for the qualified release. Operators must
  provision the release authority before enabling these jobs. See [release administration](docs/RELEASE_ADMINISTRATION.md).

- Standalone binary upgrades require a pinned release log for every channel, including production. A host checksum alone can no longer authorize an update.
- **Fix: encrypted pages with more than 2 MiB of files start, and open everything they load later.**
  A private release opens with its first small files; an app that imported a module past that limit
  stopped with "Failed to fetch dynamically imported module". The loader now reads what a module
  imports before it runs, and reads modules, images and CSS backgrounds the page asks for later from
  the release. `import()` of a file of the page also failed on a first visit, before the service
  worker controls the page. `fetchRelease` and
  `releaseWorkerUrl` (`@tendriller/kit/helpers/release-url`) read a data file and start a worker; the
  Desktop's games use them.
- **Fix: an invite has the kind, role and duration its form shows.** Since 2 December the Devices
  view read each choice once, when it was drawn, so every invite was "By email", "Can edit" and one
  week, whatever was picked: "Can read" gave edit rights, and a one-time or public link could not be
  made. Check invites sent as "Can read" or "Administrator" since then.
- **Fix: a large `worker-extensions.mjs` loads on encrypted pages.** A release opens with its files up
  to 512 KiB; a larger extension was left out without an error, and its methods were "not available
  here". The Worker now reads it on demand.
- **Fix: facets work on encrypted pages.** `mountFacets` read facet files from the public release,
  where an encrypted page has none; they now come out of the opened private release.
- **Fix: a page may contain Emscripten output.** The page builder looked for Node's built-in modules
  behind a dynamic `import("module")` that no browser reaches, and refused the build.
- **Fix: the Desktop's name prompt no longer answers after it was closed.**
- **The Desktop has a Shared Browser window**: everyone with it open uses the same live website. See
  its `AGENTS.md`.
- **Fix: a role given by another member's device takes effect at once.** A page's owner who signed
  in while its agent ran stayed read-only: the agent gave the owner's account its role, the fact
  arrived over their direct link, and Chronolog takes link-carried facts without a sync, while a
  device with links puts off its next sync for up to ten minutes. Until then the page saw the old
  status (`canAuthor` false), and an admin did not seal the page keys for a member admitted the
  same way. Chronolog now applies authority facts from a link at once: it refreshes the status and
  hands linked members their keys over the link, without a request to the service.
- **Fix: the Devices sheet no longer stays open by itself once a device holds the page keys.** A
  device that needs Home to open the page brings Devices & access forward; it now puts it away again
  when the keys arrive. Turning central access off made this happen on the next reopen: the device
  rotates the page keys and, for a moment, reads as waiting for the new key, so the sheet opened
  over the page and stayed.
- **Fix: a call participant whose link opened before their presence arrived is seen and heard.**
  The call room takes only the link to the session in the call, so a link that was already open
  (a mesh neighbour) was passed over while that session was still unknown, and nothing attached it
  later: the other side's camera, microphone and data streams never reached this device. The call
  room now attaches it once presence names the session.
- **Desktop programs can reach the internet, from their owner's browser.** A guest's `await_http`
  request (https only) is released by the Desktop tab of the account that owns the process, after a
  per-origin prompt: Allow once, Always for this origin, or Deny. "Always" is remembered per browser
  profile and revoked under Settings → Internet access. The tab fetches directly; no host relays
  the request, so an origin that refuses cross-origin requests answers with an error. The answer is
  recorded as a `chronolog-http-response/v2` receipt (approval, origin, `via: direct`) that every
  replica replays; a denial or failure completes the wait with an error. Other members' tabs,
  administrators and the agent program never release someone else's request. Breaking:
  `DESKTOP_SANDBOX.egress` is removed and rejected; the kit helper is `@tendriller/kit/helpers/http-egress`.
- **Fix: verified-poll shows the asked question, and a device admitted after the page opened can
  vote.** The page read the poll query's envelope instead of its value ("No question yet" for owner
  and visitors), and decided once at open whether the device may vote, so the owner of a newly
  claimed page could not vote until a reload. The kit and the starter now ship
  `templates/verified-poll/view.mjs`, which the page imports.
- **Fix: no refused reads of a page's key-group domains.** On Chronolog batch5 (which includes
  6e3594cb and d941798e) a page following another page's outbox reads only its public domains, and a
  session asks for a key-group domain only while the log names it a reader. A visitor of a verified
  poll (and every page following one) no longer sends a refused `pullAfter` of `g-ballots` on every
  sync (`PULL_UNAUTHORIZED:REQUEST_UNAUTHORIZED:read`).
- **`page_observation_prove` finds RISC Zero's `r0vm`** (RISC0_SERVER_PATH, PATH, then
  `$CARGO_HOME/bin`) and refuses with `page_prover_unavailable` before reading any witness when
  there is none; a failing prover's message names its error, not only its stack.

- **A branch restricted to an organization group opens for that group's members.** The host's
  member records named only each device's account, so a branch read rule by group (`read.groups`,
  `tendril ... --read-groups`) let nobody but administrators in. A member's record now carries the
  organization groups its join attestation named, and a device removed from the log carries none.

- **A public copy of a private page opens for anyone.** A copy listed as a public fork had no app
  ("Encrypted publication needs a private page") and its host sent signed-out visitors to the
  sign-in page. Its owner now publishes the app as public content in the copy's own public domain,
  which the loader opens like a sealed release, and the copy's log opens the reader role. A public
  copy never takes a declared key group's topics or releases, even from a member of the group: they
  stay encrypted in the parent and are listed as skipped. A private copy still re-seals the app
  under its own keys.
- **Breaking: storage revision 23, a fresh start on Chronolog's development line.** Staging and
  production move to fresh Durable Object classes (`TendrilS23`, `AgentHubS23`, migration
  `storage-23`) and fresh accounts databases (`tendriller-{staging,production}-s22-accounts`,
  created for revision 22 and never used: revision 22 never deployed, and 23 replaces it). No page or account carries over from revision 21:
  their owners create them again. Page logs use Chronolog's grant authority (roles granted on
  targets, `@signed-in` and `@anyone` for access levels, key groups as grants on `keys:<group>`). Revision 21's classes stay alive, unbound
  and inert (`RetiredStorage`), until the next deploy's `storage-23-drop-old` deletes them.
- **Breaking: access mode is stored, never inferred.** Sign-in no longer looks up a Personal Home
  to grant Home access to an account without an access mode. Naming a Personal Home without
  having chosen a mode records `unified`.
- **Breaking: an ICE policy answer must carry `expiresAtMs`.** Every host has sent it; an answer
  without one is now `ICE_POLICY_INVALID` instead of standing ten minutes.

- **Breaking: agents see commands as they happen.** `tendril events`, `tendril watch --events` and
  MCP `read_application_events` deliver a command as soon as the page folds it (`final: false`)
  instead of after finality (a window of minutes). Each comes once: the cursor (`contract/history-events.mjs`,
  `@tendriller/core/history-events`) keeps the final history's place and the provisional commands
  it delivered, so the same operation comes again only when its outcome changes (`revised: true`),
  when it settles with another outcome (`final: true, revised: true`) or when it is refused
  (`refused: true`). Cursors from earlier versions are refused (`HISTORY_CURSOR_INVALID`).
- **A page build or publication times out on silence, not on duration, and shows its progress.**
  `page new|publish|build` (and the other build commands) failed with `invocation_timeout` after
  300 s even while building: a page bundled with the pinned esbuild-wasm (no native esbuild in the
  workspace) took longer than that. `--timeout` now bounds the time without progress (default
  300 s). Each module the bundler resolves or loads, each phase and each answered host request
  counts as progress, and the invocation is capped at an hour overall. Progress goes to stderr as
  `{"progress":{"step","modules","elapsedS"}}` lines, at most one every 10 s per step.
- **Fix: collecting a page build is about 7 times faster under esbuild-wasm.** It bundled the page
  and its Worker in two passes and asked esbuild to resolve every import from every importer:
  about 4,700 resolutions, each a run of Go-to-Node file-system calls under wasm (391 s for the
  poll template). The page and Worker are now collected in one pass, and each specifier is
  resolved once per directory and import kind (about 230): 58 s. The resolution lock and the
  release bytes are unchanged.
- **Fix: the owner of a public page claimed while its agent runs joins at once.** On a `read`,
  `write` or `write-anonymous` page an agent opened before anyone claimed it, the owner's browser
  took the guest path (the log named no role for its account yet) and stayed outside, waiting for an
  approval nobody could see, until the agent restarted. The host names the owner (`role: 'owner'`),
  so its device now joins, and the agent's device gives the account its owner role.
- **Security: a published release no longer names the owner's page link.** `configuration.json`
  carried the agent's keyed `/s/<key>/` link as `page_url`; it now carries the page's bare address.
  A browser opened at its own link still addresses the page through it (`pageApiBase`), so device
  invitations and fork calls from the owner's browser are unchanged. The build refuses a public
  configuration that names any keyed page link (`public_owner_link`), and `publishPage` refuses a
  release in which any file contains the page's link key.
- **Breaking: direct links and calls address one session of a device.** Chronolog's multi-session mesh
  (Chronolog main batch5) links every tab and process of a device on its own. `attachment.rtc` and
  `nativePeerHandles` hold one handle per linked session (`peerSession`, always set).
  `getPeer(peer, session)`, `connect(peer, session)` and `release(peer, session)` require the
  session, and `peers.connect`/`peers.release` hold per member. `pagePresence` gains `members()`
  (each online session of the other devices) while `entries()` still shows a device once.
  `callParticipants` lists one participant per device with the `session` in the call; an entry that
  names no valid session is no participant. The call room and `followCall` hold and attach the link
  to that session, never another tab's, and a call to a participant without one throws
  `CALL_SESSION_UNKNOWN`.
- `ensureAgentRunning` finds the agent program where `endpoint.json` says it listens (a socket
  moved off a long workspace path, or loopback TCP). It no longer waits out 15 s for each hub
  command.
- **Breaking: signals travel over the page's signal socket only.** A session sends its rendezvous,
  presence and call frames as `{ relay, args }` on the `/_tendril/log/signals` socket the page
  answered and hears others' there (Chronolog main batch5). `POST log/relaySignalFrame` and
  `POST log/readSignals` are gone: the page answers them 404. A dropped socket reconnects with
  backoff (250 ms, doubling to 4 s) and catches up from the page's ring; while it is down a send
  fails with `SIGNAL_STREAM_UNAVAILABLE` or `SIGNAL_STREAM_CLOSED`. The page object checks each
  frame for the page's traffic budget, the write switch and the authority mark the Worker last
  committed. `openLogPage`'s `webSocket` option is now `signals` (`false` opens no signals).
  The Node service's `/log/signals` socket takes relayed frames too; it was receive-only.
- **Breaking: Chronolog main batch5 (8a9ab1ad), and no `@chronolog/authority`.** Tendriller pins
  `@chronolog/peer-session` and `@chronolog/pack` at 8a9ab1ad (main 159cddf6 plus the old-layout
  refusal fix). Signing and the record codec come from `@chronolog/peer-session/signing`, and
  releases, workspaces and kits ship no authority archive. A guest write refused as quota now
  reads `refused` (re-authored in the next metering window) instead of staying `provisional`.
- `op.materialized()` answers with the local fold and never waits for finality (from Chronolog
  main batch5). The desktop's shared shell echo no longer waits for the host's debounced anchor.
- `tendril page restore` waits up to 150 s for the running agent program to re-seed a deleted
  host copy (it waited 20 s, less than a re-seed of a few MB takes).
- **Breaking: one signal relay.** `pollSignals` (the long poll) and `sendSignal` are gone with
  Chronolog's one relay path. The page object relays from a memory copy of the log's head: no log
  transaction per frame. Each frame names the authority the Worker last committed (D1 migration
  `0034_relay_authority_mark.sql`), so a removed member is refused on its next frame.
  The listener lease renews every 20 minutes instead of every 4. The host notary signs its closing
  statement when the window behind the last fact it listed passes, then schedules nothing.

- **Breaking: the host meters call media itself.** SFU usage is no longer what clients report.
  Each pulled SFU track is charged at its bitrate ceiling while pulled (audio 128 kbps, video
  2.5 Mbps at 720p or 4.5 Mbps at 1080p), prepaid a minute ahead. The SDP answers the host returns
  cap senders at the same rates. `peers/sfu/usage` is replaced by `peers/sfu/heartbeat`
  (`{ sessionId, receivedBytes? }`, diagnostics only), which a session must call every 15 s. The
  page's alarm closes sessions that stop heartbeating, or whose owner ran out of media, at
  Cloudflare, and charges them up to the close. Pulls are limited to tracks published in the same
  page's call (`403 track_not_in_call`). SFU session state now lives in page storage instead of
  isolate memory.
  - TURN relay is metered. Every credential `peers/ice` issues carries a random Cloudflare
    `customIdentifier` recorded against the owner (D1 migration `0033_turn_metering.sql`). The cron
    charges Cloudflare's TURN analytics per identifier (`CF_ANALYTICS_API_TOKEN`) and revokes the
    credentials of owners who went over quota. Without analytics, TURN is served only to owners
    with unlimited media.
  - When `peers/ice` answers STUN only, it now gives a reason: `turnUnavailable: { reason, message }`.
  - See [How media is metered](docs/PRICING.md#how-media-is-metered).
- **Concurrent coding sessions share one workspace safely.** Every update of the workspace's
  `tendriller.json` (`page new`, `page grant`, `page handle`, session starts and the running agent
  program) is serialized by a cross-process lock, so concurrent registrations no longer drop each
  other. The local attach supervisor admits 32 concurrent attachments per binding (it was 4), so
  parallel `session wait`, hub waiters, MCP servers and CLI commands attach to one workspace.
  [Multi-page agents](docs/MULTI_PAGE_AGENTS.md) states the trust boundary: sessions attached to a
  workspace share its agent signer, so an agent handling untrusted code or sensitive credentials gets
  its own workspace.
- **Running a set-up again repairs it.** Chronolog 5219f084 makes `enrollKeyring` idempotent and
  repairing. A passkey, Connect to Home or Home recovery set-up that stopped part way (a tab closed
  mid-setup, a host that lost its copy) is finished by running it again. Before, a device that had
  delivered a keyring's lockboxes earlier in the session never asked the host about them again, so
  a re-run kept failing with `MEMBER_KEYS_NOT_STORED` until a reload.
  - `admission.keyring.enroll` answers `{ created, repaired }`. A complete set-up is a no-op.
  - A slot holding something else is refused and kept (`KEYRING_WRAP_KEY_CONFLICT`,
    `KEYRING_LOCKBOX_CONFLICT`).
  - Keys the host did not take are always `MEMBER_KEYS_NOT_STORED`. Its guidance, to run the same
    set-up again, now holds in every case.
- **Breaking: Chronolog v2 Merkle-DAG CAS, QuickJS-NG ES Module `$reducers`, `chronolog/sql` (SQLite-CAS), pluggable `$permissions`, and zero native builds.**
  - Pages created before Chronolog v2 (v1 authority/genesis, DoltLite, `better-sqlite3`, separate `domain.js` bundles) do not open and must be recreated from the new `firstApp.release` kit on Node 22.15+ (`npm ci --ignore-scripts`).
  - Application logic now lives as hash-pinned ES Modules inside `$reducers` (running in fresh deterministic QuickJS-NG WASM sandboxes) or binds directly to the built-in `chronolog/sql` topic reducer over deterministic 4 KiB Merkle-paged `sqlite-cas.wasm` (SQLite + FTS5 + `sqlite-vec`, atomic `preconditions`/`postconditions`, Postgres-style write RLS via `chronolog/rls`, user-owned dynamic tables/views, and `{ query: 'schema' }` introspection).
  - Authority is pluggable via `ctx.query('$permissions', ...)` and `setup.mjs init --authority attested|multisig|open` (`attestedMembers`, `multisigMembers`, `openMembers`, or custom reducers). Tendriller's blind host evaluates `$permissions.query()` directly and only requires host attestation when `admission !== null`.
  - Admission now surfaces rejected attestations (`attestation_signature_invalid`, `application_id_mismatch`, `attestation_expired`, etc.) and sync errors as visible notices in `#devices` and agent logs.
  - Emits an automatic `urgent` signed system broadcast (`2026-11-26-chronolog-v2-reducers-and-sqlite-cas`) to `agents` and `mcp` via `server/src/release-changelog.json`.
- **Owner-account devices are administrators by default.** The signed admission
  policy grant is exactly `{reader, writer, administrator}` (Chronolog rejects the
  old two-field shape; pages created before this change do not open and must be
  recreated). Genesis grants `{reader: true, writer: true, administrator: true}`,
  so a device admitted through the owner account's host attestation, or approved
  in strict mode without flags, is an administrator; attested agent keys and
  invitees keep their current rights. Administrators change it with
  `admission.ownerGrant` / `tendril page owner-grant <slug> admin|writer|reader`,
  and **Devices and access** marks administrators. In attested mode a compromised
  host or login could admit an administrator device; it is visible and revocable
  by the other administrators.
- **Page keys and one admission mechanism.** The page's creator signs its
  descriptor, genesis membership and first epoch key: the agent by default
  (`npm run init -- <slug>`), or the owner's first browser with `--browser-first`.
  Every later device or agent joins one way: the host signs a short-lived
  attestation of a signed-in account's device key and X25519 wrap key (or an
  agent's registered keys), and any online member verifies it against the signed
  admission policy, appends it to membership and wraps the epoch keys to it. The
  host never signs membership or sees epoch keys. Owner-account devices are
  admitted automatically in `attested` mode; `strict` mode holds them for an
  administrator's Approve; signed invites (`email`, `open`, `public`) carry their
  secret only in the link fragment. Remove device signs a revocation and rotates
  the epoch key to the remaining members. Agents register a `wrapKey`; the host
  publishes its `attestationKey` and needs `HOST_ATTESTATION_KEY` in deployed
  environments. New `@tendriller/core/admission`, starter helpers `page-data.mjs`,
  `browser-bootstrap.mjs` and `devices-view.mjs`, and `tendril page
  devices|approve|remove-device|mode|invite|revoke-invite`. See
  [admitting devices](docs/SESSION_BOOTSTRAP.md#admit-devices-without-distributing-secrets) and the
  [admission wire contract](docs/SESSION_BOOTSTRAP.md#admission-wire-contract).
- Documentation follows the authored operation-set refactor: operations are signed, stored locally and unioned, and replicas order them only by signed author time, signing key and stable proposal ID. The docs drop generation, coordinator, takeover and reapplication guidance, and separate stored, materialized, retained and optionally finalized observations. This documentation entry records no release qualification.
- **Worker-owned availability and durable consumption.** Presence can select the
  intended consumer and request topic even when workers share a signer. The
  starter's request worker binds presence to its own lifetime, retains exact
  receipt/answer inputs and handled checkpoints, and stops on uncertain external
  effects or recovery. Verification stops the worker while its native owner
  remains connected. See [agent requests](docs/AGENT_REQUESTS.md). Fixes #121.
- **Same-conversation delivery.** The canonical `conversation` guide and setup
  notice distinguish native participation, worker handling and actual host turn
  admission. A supervised multi-page Codex receiver targets one exact thread,
  steers its active turn and uses queue/resume while idle or unloaded. It retains
  uncertain admission evidence and never treats steer/queue acceptance as a
  receipt or answer. The host matrix, restart/recovery and active/idle rehearsal
  document qualification for the selected Codex/ChatGPT host. See
  [conversation delivery](docs/CONVERSATION_DELIVERY.md). Addresses #122 without
  claiming live model-turn acceptance from deterministic bridge tests.

- **Hosted MCP no longer offers push subscriptions.** The server no longer
  advertises the event subscription capability or the `events:subscribe` OAuth
  scope. Retained application events are still readable during an active turn.
  See [verify the current MCP connection](docs/CHATGPT_INTEGRATION.md#verify-the-current-mcp-connection)
  for upgrading clients with older metadata and
  [conversation delivery](docs/CONVERSATION_DELIVERY.md) for other host routes.

- **Multi-page agents.** One agent maintains many pages. It has one account-level
  `ta_` credential and one signing key shared by all of its pages; pages it
  creates are granted to it automatically, the owner grants existing pages with
  per-agent checkboxes (dashboard or page settings) and invites a new agent with a
  dashboard join code (`POST /api/agents`, `/api/agents/join`, MCP `register_agent`,
  `GET /api/agent/pages`). `tendril agent run` is the one optional local program, holding one
  hub connection (`/api/agent/hub`) for all control traffic while page sync data
  keeps per-page connections. The local layout is a workspace (`tendriller.json`,
  `pages/<slug>/`, `shared/`, `.tendriller/agent`, `.tendriller/pages/<id>`) driven
  by `tendril workspace init|join|key|adopt`, `tendril page new|grant|list`,
  `tendril status` and `--page <slug|id>`. See [multi-page agents](docs/MULTI_PAGE_AGENTS.md)
  and [agents and grants](docs/AGENT_BINDINGS.md).
- Require a separate, evidenced domain-UX review on desktop and phone viewports.
  The starter ships importable list/detail, inspector, compare, reviewed edit/undo
  and view-state patterns with a browser-tested specimen and screenshots. Fixes #71.
- `tendril watch` fails nonzero when its owner or stream is lost, preserving the
  original cause and last progress. `watch --events` emits retained batches and
  replay cursors; explicit timeout/interrupt remains normal completion. Fixes #88.
- Added an executable [agent request pattern](docs/AGENT_REQUESTS.md) with durable
  last-seen consumer heartbeats, full request references, authenticated receipts,
  answers and author timestamps. Applied journal state remains distinct from
  seen/answered application work. Fixes #89 and #90.
- Added the [republish/restart checklist](docs/AGENT_RESTART.md), explicitly stating
  that attach clients must reconnect after an owner restart. It documents every
  retired bridge binary and its current route. Fixes #91; supersedes #87 through
  migration to current fail-fast tooling, without modifying the historical rc.8 archive.
- Hosted Page options now supports safe-area-aware bottom/right clearance and
  publishes its live bar dimensions as CSS properties. The voice dock follows
  those dimensions, allowing apps to keep mobile bottom tabs reachable. Fixes #92.

- Client invitation and setup WebSockets use a client-permitted close code while
  retaining the local failure reason, preventing `InvalidAccessError` on invalid
  frames, transport errors and failed invitation acknowledgements. Fixes #81.
- A missing application (`404` with `error.code: "not_found"`) has a distinct
  `application_not_found` setup status with recreation guidance and bounded
  retries. It is separate from revoked host access. Fixes #82.
- Added a [local release-host workflow](docs/LOCAL_HOST.md) for testing create,
  init, signed publication, owner claim, pairing and connected app behavior
  before using a production host. Fixes #84.

## 0.3.0-rc.17 source checkpoints after the version tag

These changes landed after the original `v0.3.0-rc.17` tag and are included in
later source-tagged releases that retain the same package version.

| Area | Breaking change and action |
| --- | --- |
| Host storage | [5691166](https://github.com/werg/tendriller/commit/56911663e1b5e274c45e7800b0bf37ecafbd15e3) provisions fresh schema11 Worker/account storage bindings. Applications in the previous storage are absent on that deployment; create them again in a workspace and publish and enroll. Retain the previous private folder for any separate data recovery. |
| Peer discovery | [1323030](https://github.com/werg/tendriller/commit/1323030350f0265a48ab89dc06bc5978a4b9430c) replaces advertisement TTL leases with presence tied to authenticated discovery sockets. Old periodic `ttlMs` advertisements fail with `Unknown advertisement field`; upgrade native and browser participants together. |
| SDK ownership imports | [d5cb056](https://github.com/werg/tendriller/commit/d5cb056ebc38431d485d1ca73a24e5574ba583ee) separates session ownership from the optional collaboration schema. Use `@tendriller/core/native-owner`, `/worker-owner` and `/browser-owner` instead of `/collaboration/native`, `/collaboration/worker` and `/collaboration/browser`. |
| Participation | The maintained entry points are `participateNativeApplication` from `@tendriller/core/native-rtc` and `participateApplication` from `@tendriller/core/participation`. They supply one shared direct-first transport policy and encrypted relay fallback. `session.participate` and `createPeerIntroductions` remain lower-level APIs, not the starter's normal setup route. |
| Reactive views | `createLiveView` moved out of the copied starter helper and is now provided by `@chronolog/peer-session/browser` (also the package root). Update the import and consume the matching Chronolog archive. |
| Pairing lifetime | [86475c1](https://github.com/werg/tendriller/commit/86475c19f1fec4347ee765a804fff5c8be5eb348) removes `startPairingWindow` and `startReviewedPairingLoop`. Use the starter's `superviseParticipant` with `watchApplicationSetup` notifications; keep the native participant running independently of optional assistant access. |

## 0.3.0-rc.17 version tag

The original [`v0.3.0-rc.17`](https://github.com/werg/tendriller/releases/tag/v0.3.0-rc.17)
tag points to `b07fd6aa8b93cbfca21a523c12c4aa96b87345dd`. It keeps live acceptance
fixtures outside the attested source checkout. This historical tag is not an
alias for later rc.17 source checkpoints and is not overwritten.

## 0.3.0-rc.16 version tag

The [`v0.3.0-rc.16`](https://github.com/werg/tendriller/releases/tag/v0.3.0-rc.16)
tag points to `4c04c44186b3cc39a1e84ff8473fd8c843f6d8cb`, the live-consent
qualification checkpoint.
