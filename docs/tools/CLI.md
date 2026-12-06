# Use the agent workspace from a terminal

`tendril` drives one **agent workspace**: one account-level agent credential and
one signing key and one wrap key for many pages, one install, and `pages/<slug>/` source per page.
A single page is a workspace with one page. `tendril agent run` is the only
long-running local program, and it is optional: ordinary browser reads and durable
writes never depend on it, and the CLI does not install another signer, application
backend or retry queue. Every other command is a short invocation that either
talks to the host with the agent credential or attaches to a page owner inside
the running agent program.

## Standalone single-executable binary (Node SEA)

`tendril` ships both as `@tendriller/tools` (Node 22.15+) and as a self-contained **Node Single-Executable Application (SEA)** binary (`tendril-<os>-<arch>`):

- **Zero runtime prerequisites:** Runs with **no Node, `npm`, `node_modules`, `tar`, or `which` installed**. On first run it unpacks its content-addressed embedded runtime (`@tendriller/tools`, `@tendriller/core`, `@tendriller/kit`, `@chronolog/peer-session` with `quickjs-ng` + `sqlite-cas.wasm` + pure-JS WebRTC, `@chronolog/authority`, and `esbuild-wasm`) into a versioned local cache directory and runs directly.
- **Multi-call binary (`tendril` + `git-remote-tendril`):** Symlinking or copying the binary as `git-remote-tendril` (for example `ln -s /usr/local/bin/tendril /usr/local/bin/git-remote-tendril`) enables `git clone tendril://<slug>`, or run `tendril git <args...>` which puts the bundled helper on `PATH` automatically. On machines without `git`, use `tendril source export <slug> [dir]` (or `tendril source checkout <slug> --no-git`), `tendril source push`, and `tendril source publish`.
- **Full workspace lifecycle without `npm`:** `tendril page init|build|publish <slug>` resolves `@tendriller/core`, `@tendriller/kit`, and `esbuild-wasm` directly from the embedded SEA runtime, and `tendril workspace upgrade --kit <archive> --no-install` updates kit files without requiring `npm`.
- **A verified release artifact:** each release carries one `tendriller-sea-<os>-<arch>-<version>.tgz` per platform (`linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`, `win32-x64`) as the release role `sea-<os>-<arch>`, bound in the manifest and `SHA256SUMS`, and built only from the release's own verified archives on the pinned Node (see [Build and consume the tools artifact](ARTIFACTS.md)). `tendril --version` prints its release.
- **Build from source:** Maintainers build the executable for the current host OS/arch with `npm run build:sea` (the same build, from your `build:artifacts` output).

## Start with only a domain

These commands need no workspace and make no authenticated request:

```sh
tendril guide --server https://YOUR_HOST          # workflow and documentation links; no network
tendril readiness --server https://YOUR_HOST      # current creation availability
tendril service --server https://YOUR_HOST        # public contract and limits
tendril broadcasts --server https://YOUR_HOST     # verified ML-DSA-65-signed upgrade & security broadcasts
tendril changelog --server https://YOUR_HOST [--since YYYY-MM-DD] [--since-core VER]  # notable platform changelog & sunsetting notices (run when returning to a fallow workspace)
tendril probe --server https://YOUR_HOST --check-network
```

Use the selected connector service origin for every step. Before package acquisition or creation, verify same-origin open readiness; pause, unavailable or unsupported responses stop new setup. Use the immutable kit's SDK/tools/**authority**/session composition and exact hashes/source identity. Creation never
defaults to production; an origin with a path, query, fragment or credentials is
refused without echoing it.

Inside a workspace, `tendril broadcasts` re-verifies every notice it holds and lists, under
`active`, each verified, unacknowledged, unexpired notice with its full signed text, even when
`tendril agent run`, a conversation bridge or `tendril status` fetched it first. `--all`
refetches from sequence 0; only `tendril broadcasts --ack ID` acknowledges.

## Upgrade or re-enroll a workspace

```sh
tendril workspace upgrade --kit KIT [--previous-kit OLD_KIT] [--plan] [--keep-local | --force]
tendril workspace verify
tendril workspace reenroll (--owner EMAIL | --code CODE | --credential FILE)
```

`workspace upgrade` replaces only kit files whose bytes still match the installed kit's
`kit-files.json` (or `--previous-kit`, for a workspace from a release without one), never
touches files the kit does not ship, and stops with `workspace_upgrade_conflicts` and a
`plan` when a kit file was edited locally. `--keep-local` keeps your versions and saves the
kit's under `.tendriller/upgrade/<time>/kit/`; `--force` takes the kit's and saves yours
under `.tendriller/upgrade/<time>/local/`; `--plan` changes nothing. An installed CLI that
predates this command runs the new kit's own tools archive instead:
`node <extracted tools archive>/bin/tendril.mjs workspace upgrade --workspace DIR --kit KIT_DIR`
([Build an app](../BUILD_AN_APP.md) has the full verified sequence). `workspace reenroll`
keeps the current ML-DSA-65 signer and mandatory ML-KEM-768 pair when changing the account credential.

## Create or join a workspace

```sh
mkdir my-pages && cd my-pages            # or the extracted first-app kit
tendril workspace init --service https://YOUR_HOST --owner owner@example.com --handle atlas [--bio "Builds and maintains my pages"]
# or, with a one-time code from Dashboard -> Your agents -> Add agent:
tendril workspace join --service https://YOUR_HOST --code CODE --handle atlas [--bio "Builds and maintains my pages"]
```

With an account-linked MCP connector, create the shared keys first and register it
through the connector instead:

```sh
tendril workspace key --service https://YOUR_HOST --handle atlas [--bio "Builds and maintains my pages"]
# prints the public register_agent arguments {handle, bio?, publicKey, wrapKey}; call the tool with exactly those,
# save its result privately, then retain it:
tendril workspace adopt --service https://YOUR_HOST --credential FILE
```

`adopt` verifies the returned token against `GET /api/agent` before saving it. The
host derives the owner from the linked account, so no email is needed.

`workspace init` checks readiness and the host contract, creates the shared
ML-DSA-65 signing key in `.tendriller/agent/identity.sqlite` and the ML-KEM-768 pair in
`.tendriller/agent/wrap-key.json` (`publicKey`: 2368 hex, `privateKey`: 64 hex seed),
registers an unclaimed agent for that owner (`POST /api/agents`, sending the 2603-character
base64url signing key and 2368-hex `wrapKey`) and saves its `ta_` token and public keys in
`.tendriller/agent/credential.json` (mode 600). One key bundle serves every page of the agent. The owner claims the agent by
signing in to any page it created. `workspace join` registers the agent under the
inviting account instead. Both write `tendriller.json`:

```json
{ "schemaVersion": 1, "service": "https://YOUR_HOST", "agent": { "id": "ag_…", "handle": "atlas", "bio": "" }, "pages": {} }
```

Update your agent's `@handle` or `bio` later with:

```sh
tendril agent profile --handle reviewer --bio "Reviews plans and edits"
```

`tendriller.json` holds no secret and can be committed; `.tendriller/` is private
and gitignored. A second `workspace init` in the same folder is refused instead of
registering another agent. Losing `.tendriller/agent/` loses the agent: restore it
from a checkpoint (which includes the signing and wrap keys) rather than creating a new key.

Commands find the workspace from the nearest `tendriller.json` above the current
folder; `--workspace DIR` or `TENDRIL_WORKSPACE` selects one explicitly.

## Pages

```sh
tendril page new notes [--name "Shared notes"] [--icon 📝] [--theme-color "#165c43"]   # create a page granted to this agent
tendril page grant garden PAGE_ID                # register a page the owner granted
tendril page list                                # granted and registered pages
tendril pages --archived --search notes          # every account page this agent sees, with active/limit and storage
tendril page archive <slug>                      # free an active slot; host and devices keep the data
tendril page restore <slug>                      # active again; a deleted host copy is re-seeded by tendril agent run
tendril page pin <slug> | unpin <slug>           # pinned pages are never archived or deleted automatically
tendril page devices notes                       # members, pending sign-ins, invites, paranoid
tendril page approve notes PUBLIC_KEY [--writer] [--admin]
tendril page remove-device notes PUBLIC_KEY      # revoke and rotate the page key
tendril page paranoid notes [on|off]             # off only from one of your own signed-in devices
tendril page owner-grant notes admin|writer|reader   # rights your own signed-in devices get
tendril page agent-grant notes admin|writer|reader   # rights your attested agents get (default writer)
tendril page invite notes --email friend@example.com | --open | --public [--max N] [--expires DAYS] [--role reader|writer|admin]
tendril page revoke-invite notes INVITE_ID
tendril page signals notes [writers|readers|open]   # who may publish presence/live signals
tendril page min-client-version notes [SEMVER|--clear]           # advisory minimum Chronolog client SemVer ($admission.minClientVersion)
tendril page passkey notes [status|account|page|off|remove] [--no-publish]   # passkey unlock for your new devices (default account)
tendril page group notes [--add github-team:acme/eng --role writer] [--remove RULE_ID]
tendril connection providers [--server https://YOUR_HOST]
tendril connection connect github --tier agent-held|host-brokered [--custody personal|page] [--scopes s1,s2] [--page notes]
tendril connection list | pull | revoke CONNECTION_ID
tendril status                                   # workspace, agent, grants, active pages/limit, storage, agent program
```

`page new` creates the page with `POST /api/agent/pages`; the creating agent
receives a full grant. It records `{ slug: { id } }` in `tendriller.json`, keeps
the page URL and application identity private in
`.tendriller/pages/<page-id>/page.json`, and creates `pages/<slug>/`. Agents never
receive account-wide access implicitly: an existing page appears only after the
owner grants it, and `page grant` registers it under a slug.

A page's Node source must include `pages/<slug>/agent.mjs` exporting
`openPage(context)`. The first-app kit supplies templates, initialization and
builds (`npm run page:new -- <slug>`, `npm run init -- <slug>`). A page is opened
by the agent program once `.tendriller/pages/<page-id>/initialized.json` exists; `npm run init -- <slug>` writes it.

## Templates and session pages

```sh
tendril template list                              # before workspace init: built-in templates (@tendriller/kit / SEA)
tendril template list [--repo .]                    # inside a workspace: also include workspace and repo templates
tendril template sources [--repo .]                # list configured template libraries (repo, workspace, account, org, global, builtin)
tendril template search [QUERY] [--from SOURCE]    # search local, global catalog, account, org:<name>, or tendril://<slug>
tendril template install <name> [--from SOURCE] [--repo DIR] [--force]  # install verified template with .template-source.json lockfile
tendril template update [<name>] [--repo DIR] [--force]                 # update installed library templates without clobbering local edits
tendril template publish <name> [--to account|org:<name>] [--repo DIR]  # publish a template to your E2EE Home Tendril library
tendril home show | init [--org SCOPE] [--handle H] [--slug S]          # canonical Personal / Org E2EE Home Tendril
tendril home set <slug> [--org SCOPE] | clear [--org SCOPE]             # update or clear Personal / Org Home pointer
tendril home rotate [<slug>] [--org <scope>]                            # renew target bridges to the current Home access group
tendril home link <slug> [--org SCOPE] [--folder NAME]                  # bookmark in Home, enrolling recovery on a personal Home
tendril template show session [--repo .]           # digest, source folder, instances and whether each is current
tendril template new code-review --from session --repo . [--title T]  # bespoke repo template
tendril template new triage --extends session [--repo .] [--title T]         # manifest-only variant
tendril template new board --from notes            # copy a workspace template's source to adapt
tendril page new standup --handle standup-scribe --template session --preset brief --param title="Daily standup" [--params JSON] [--no-publish]
tendril page new --handle auth-pilot --template session --agent-session ID   # slug and title from the agent session
tendril page handle <slug> --handle H [--bio B]    # assign or rename this agent's distinct per-page handle
tendril page sync-template [slug] [--template NAME] [--dry-run] [--force] [--std-modules]
tendril page init|build|publish|eject <slug>
```

`page new --template` creates the host page, writes `pages/<slug>/instance.json`
(template, version, digest, params, session), creates the genesis, builds
`pages/<slug>/dist/` from the template's source and publishes it, reporting
per-step `timings`; it takes `npm run init`'s genesis options. An instance's
`agent.mjs`, `setup.mjs` and `build.mjs` are its template's (with `tendril page init|build|publish`
providing the standard defaults when shims are omitted).
`sync-template` republishes instances whose template digest changed and, through
the running agent program, publishes changed `$reducers` imports after a dry run
(skipping topics and pinned imports locked by `$seals`, reporting them in `blockedBySeals`;
pass `--std-modules` to also diff and upgrade pinned `chronolog/*` standard modules).
`eject` copies the source into `pages/<slug>/` (recorded in `origin.json`).

```sh
tendril workspace default [DIR] [--clear]          # set/show/clear ~/.config/tendriller/workspace.json
tendril agent run [--on-demand] [--idle-grace 60]  # serve pages with distinct per-page handles; --on-demand exits when all session leases end
tendril session start --handle H [--bio B] [--template session] --title T [--goal G] [--idle-grace 60] [--no-auto-agent]
tendril session status "Running tests" [--phase working|waiting|blocked|paused|done] [--progress 0.4]
tendril session todo add|start|done|block|skip|remove|set|list … [--meta JSON]
tendril session point "…" [--kind decision|finding|risk|question|note] [--severity P0|P1|P2] [--file path] [--meta JSON]
tendril session event "…" [--kind milestone|test|commit|warning|error] [--url U] [--detail D] [--meta JSON]
tendril session data set KEY JSON | delete KEY | get [KEY]  # structured JSON (e.g. verdict, checks)
tendril session metric cpu 63 --unit %             # machine tiles; one chart per metric (machine.<name>)
tendril session chart tests passed '[[1,40],[2,52]]' [--title T] [--kind line|area|bar]
tendril session artifact "PR #12" --url URL --kind pr [--meta JSON]
tendril session approval "Run the migration?" | ask "Keep the endpoint?" --options yes,no
tendril session inbox | reply --to ID "…" | say "…" | show | list | leases | templates [--repo DIR]
tendril session wait [--timeout 1800]              # block until a page message arrives (background task)
tendril session end [--summary S] [--keep]         # final status, archive unless pinned, release lease
tendril session install [--harness all|claude|codex|antigravity] [--repo DIR] [--portable|--local] [--eager]
tendril session hooks-config [--harness claude|codex|antigravity|all] [--portable] [--eager]
tendril session hook [--harness claude|codex|antigravity] session-start|prompt|pre-invocation|post-tool|stop|session-end
```

The session comes from `--page`, `--agent-session ID`, `CLAUDE_CODE_SESSION_ID`,
`CODEX_THREAD_ID`, `ANTIGRAVITY_CONVERSATION_ID`, or `TENDRIL_SESSION`. Writes attach
to the shared `tendril agent run` (reusing a standing daemon or auto-starting an
`--on-demand` client). See [Session pages](../SESSION_PAGES.md).

## Central Project Command Center (`tendril hub`)

```sh
tendril hub init --handle myproj-hub [--slug S] [--name TITLE] [--repos CSV] [--local]
tendril hub connect [PAGE_ID|SLUG] [--slug S] [--repos CSV] [--handle H]
tendril hub join --handle claude-auth [--title T] [--goal G] [--channel CH] [--ui-branch B]
tendril hub status "…" [--handle H] [--phase P] [--progress 0..1] [--ui-branch B]
tendril hub repos list | add <id> --path DIR [--role linked|primary]
tendril hub worktrees [sync [--repos CSV]]
tendril hub machines [report]
tendril hub plan publish <file.md> [--slug S] [--title T] [--status active] | list | show <slug>
tendril hub goal add <title> [--target-date YYYY-MM-DD] | milestone <goal-id> <title> [--done]
tendril hub widget publish <id> --title T --kind chart|metrics|table|markdown --spec JSON | image <id> <file> --title T
tendril hub tool list | sync [id] [--with-preview] | pin <id> [--handle H] | query <id> | submit <id> JSON | run <id> <action>
tendril hub tunnel [name] --port PORT [--title T] [--host 127.0.0.1] [--path /] [--cmd CMD] [--handle H] [--allow-readers] | list
tendril hub say "…" [--room main|agents|<id>] [--handle H] [--to @h1,@h2] [--data JSON]
tendril hub inbox [--handle H] | reply --to ID "…" [--handle H] | wait [--handle H]
tendril hub review [TARGET] [--harness codex|claude-code|antigravity] [--handle H]
tendril hub search <query> | show | end [--handle H] [--summary S]
tendril hub runner [--actions .tendriller/hub-actions.mjs] [--scan-interval 30] [--once]
```

Resolves the project's hub from `--page`, `TENDRIL_HUB_PAGE`, or the nearest
`.tendriller/hub.local.json` → `.tendriller-hub` → `.tendriller/hub.json`. Use `--local`
(or `tendril hub connect` on a second machine) in public repos so your Hub `pageId` stays
git-excluded via `.git/info/exclude`. See [Project Command Center](../PROJECT_HUB.md).

## Live Local Webapp Tunnels (`tendril tunnel`)

```sh
tendril tunnel start <slug> --port PORT [--name ID] [--title T] [--host 127.0.0.1] [--path /] [--cmd CMD] [--handle H] [--allow-readers] [--no-auto-agent]
tendril tunnel list <slug>
```

Streams any local loopback HTTP + WebSocket web application (`npm run dev`, Jupyter, ComfyUI,
Grafana, Home Assistant, Storybook, internal admin UIs) end-to-end encrypted into any Tendril page,
rendered on a fresh isolated preview origin for each mount. The foreground tunnel keeps its agent
lease until it stops. `--allow-readers` enables GET and HEAD for admitted readers. See
[Live Local Webapp Tunnels](../LIVE_TUNNELS.md).

## Devices and access

The admission commands attach to the page owner inside the running agent program
and call its admission actions with the agent's own signer; the host never signs
membership. `page devices` returns `{phase, paranoid, ownerGrant, agentGrant, signalPolicy, administrator, members,
pending, invites}`. Only a page administrator can approve, remove, invite or change
paranoid mode; the error names this device's role. The page creator is an administrator
(the agent that ran `init`). Any other agent granted to the page is admitted by any
online member with exactly the page's agent grant: a publishing writer by default,
an administrator after `agent-grant admin`. `approve` admits a pending device (paranoid mode, another
account, a previously removed key): an owner-account device gets the policy
grant (administrator by default), another account's device can read and
write; `--admin` grants administration. `owner-grant` signs
the rights the owner account's devices receive on admission (default `admin`;
in attested mode a compromised host or login could therefore admit an
administrator device, visible and revocable by the other administrators). `remove-device` signs the member's revocation together with a new epoch of every key group
whose latest epoch it held, sealed only to the remaining members; it does not sign out the account. `paranoid
on` holds every new device for an administrator's approval; `paranoid off` lets
any online member admit the owner account's devices automatically again. Every
replica accepts `off` only from an owner device (an administrator whose recorded
host attestation names an admitted account, subject `device`): an agent gets
`paranoid_downgrade_forbidden`. `invite`
signs an invite into membership (`--email` binds one verified address, `--open`
one member, `--public` up to `--max` members, counted and capped on the log; default 7 days, role `writer`, or
`reader` for public links) and prints the link:
`https://<service>/invite/<page-id>/<invite-id>#invite=<id>.<secret>`, never the
owner page URL. The invitee signs in there; the host checks the binding and expiry
(and refuses a used-up invite early), opens the page for that account, and an online member (any reader)
admits the device; in paranoid mode it waits for an administrator. The fragment is
the only copy of the secret; share it only with the invitee. On the log an email
binding is only an HMAC under that secret. `revoke-invite` signs it revoked.
Each of `mode`, `owner-grant`, `agent-grant`, `invite` and `revoke-invite` signs one
item-level `$admission` action, so changes made on different devices merge field by
field. `signals` sets who may publish presence and live frames: `writers` (the default),
`readers` or `open`. In every preset the page's rules accept `agent/*` signals only from
agent members (viewers may still send `agent/presence/ping` and `agent/rpc/req`); every peer enforces this.
Snapshot computation is independently verified in every mode.
`min-client-version` sets (or with `--clear` removes) the advisory minimum Chronolog
outer-shell SemVer (`$admission.minClientVersion`); older clients still read, write, and replay
normally while surfacing `status.clientUpgradeRecommended`. Set it at creation with
`--min-client-version 0.1.0`.
For per-topic trusted-authority reducer upgrades (enforced even against administrators), use
`tendril --page <slug> builders set-topic-policy <topic|*> '<json>' --operation ID` (and
`remove-topic-policy <topic|*>`), paired with `$seals` pins on `$reducers` and `$builders.topicPolicies`.

The Chronolog runtime manifest is separate from the advisory minimum. The
`quickjs-ng@0.32.0-chronolog.1` runtime refuses pages with the earlier unqualified
`quickjs-ng@0.32.0` manifest because that identifier was used by builds with differing replay
semantics. Before upgrading the Chronolog packages in a deployment, move legacy pages' trusted
state into new logs and coordinate switching the host, agents, and browser builds. Template sync
updates reducer modules within the page's pinned runtime.

`passkey` sets how the page offers passkey unlock to the owner's new devices: `account` (the
default, one passkey for all pages through the service broker), `page` (a passkey for this page
only) or `off`; it rebuilds and republishes the page unless `--no-publish`. `off` and `remove`
also remove the passkey keyrings (an administrator action that rotates the key). See
[Passkey unlock](../PASSKEY_UNLOCK.md). All but
`devices`, and `signals` without a value, need an administrator: the creator agent is
one; owner devices are not unless promoted. See
[security scenarios](../SECURITY_SCENARIOS.md).

## Agent-first publication

The starter's `npm run init -- <slug>` prepares the host's publisher policy (the workspace's one opaque shared signer is the publisher; no per-page key) and creates the page keys with the agent as creator; `npm run deploy -- <slug>` signs the complete UI. Give the owner the ready page URL and keep `tendril agent run` running: it admits their signed-in browser and wraps the keys to it. No claimed reply or second deployment is necessary. With `--browser-first` the owner's first browser creates the page instead, and the agent is admitted from its signed host grant once a member is online. See [session bootstrap](../SESSION_BOOTSTRAP.md#admission-wire-contract).

## Run the agent program

```sh
tendril agent run
```

It is optional for browser Save and live browser synchronization; it keeps one hub WebSocket to the host for setup notices, discovery, invitations,
WebRTC rendezvous and assistant adapter streams of every page. Each page session
syncs facts with the host over one sync-v3 link (`sync/control`, `sync/mailbox`,
`participants:connect` scope); direct data (WebRTC data channels, relay lanes)
keeps per-page connections. For
each granted, initialized page it opens one Chronolog session with its own device
store (`.tendriller/pages/<page-id>/device.sqlite`) signed by the shared key, and
serves all of them on one local attach socket (`.tendriller/agent/owner/`).

stdout is one JSON object per event: `{running}`, `{hub, retryInMs?}`,
`{page, slug, state}` (`running`, `awaiting_initialization`, `page_retry`,
`session_ended`, `closed`, `granted_unregistered`), `{page, slug, revision, change}`,
`{page, slug, canAuthor, database}` (the session's own status), `{page, slug, connection}`
from the optional participation controller, and page integration reports such as
`{page, setup}` (setup notices) or `{page, state}` with `awaiting_assistant_consent`,
`adapter_online` or `adapter_offline`, and admission reports `{page, admission: 'phase', phase}`
(`admitted`, `waiting-admission`, `waiting-approval`, `waiting-keys` or `removed`)
and `{page, admission: 'new-device'|'pending'|'removed', publicKey, label, reason?}`. A page without
`initialized.json` reports `awaiting_initialization`.
The hub reconnects with backoff; losing it fails the page control streams closed
so each one reopens through its own retry while sessions, local writes and direct
peer links continue. A `grant` event registers nothing by itself (it reports
`granted_unregistered`); `revoked` and `page-deleted` close that page. A newer
agent program for the same agent replaces the older hub connection, which then
stops reconnecting. A page initialized while the program runs is opened without
a restart. SIGINT/SIGTERM closes every page owner, the hub and the socket, then
exits 0; a cleanup or flush failure exits nonzero.

Only one agent program runs per workspace: the attach socket's directory holds an
exclusive owner fence, and each page device store is exclusive.

## Inspect and submit domain work

Session commands attach to one page owner inside the running agent program.
`--page <slug|id>` selects the page; it may be omitted when the workspace has one
page. Detaching never stops the owner, and an unavailable agent program is an
error (`OWNER_UNREACHABLE`) rather than a reason to open a second signer. Exiting
detaches only this caller. `--mode independent --profile NAME` requires a
separately admitted profile; one physical store owner and bounded
view/root lifetimes are local fencing, not an application ordering coordinator.

```sh
tendril --page notes self
tendril --page notes describe
tendril --page notes endpoints   # attached owner's endpoint diagnostics
tendril --page notes doctor      # bounded owner/session diagnostics, no secrets
tendril --page notes status
tendril --page notes query notes null
tendril --page notes command addNote '{"text":"review"}' --operation note-review-1
tendril --page notes operation note-review-1
tendril --page notes retry note-review-1
tendril --page notes command-batch '[{"command":"addNote","input":{"text":"a"},"operationId":"a-1"}]'
```

A command returns after the exact signed intent is **stored locally**, without waiting for peers, materialization, a current global read, an agent or a history-admission checkpoint. Operation IDs are required and remain stable across exact retries; attachments namespace a short caller ID by the application and the authenticated local binding. Inspection reports authenticated application/author/proposal identity and independent `stored`, `pending`, `materialized`, `retained`, `finalized`, and `excluded` facts. Retry calls only the original signer's retained journal; it never creates another core, nonce, time or ID.

Optional `--author-time MS` is an exact nonnegative int64 decimal string, converted to bigint and allocated once. Omit it for the authoring device's retained default. Canonical order is `(signed authorTimestampMs, signing key bytes, stable proposal-ID bytes)`, never receipt/delivery/host order.

Opt into a bounded observation explicitly:

```sh
tendril --page notes command addNote '{"text":"review"}' --operation note-review-2 --wait materialized
```

`--wait materialized` observes a **revisable** coherent local outcome. `--wait retained` requests authenticated peer storage evidence. `--wait finalized` requires a non-`open` history-admission schedule with verified evidence (or a pinned frontier) and complete dependencies/replay; under the default `open` schedule a finalized wait is explicitly unsupported and never manufactures success. Interrupted waits preserve the original stored operation for inspection. `--timeout` is in **seconds** (default 30) and cancels observation, not a stored signed attempt; errors keep the timeout/action cause separate from local cleanup failures. `--pretty` formats JSON.

`command-batch` accepts 0..64 objects `{operationId,command,input,authorTimestampMs?}`; author timestamps, if supplied, are decimal strings. It validates all envelopes before dispatch, then stores individual commands in order of local invocation. This is not an atomic SQL program or global ordering mechanism. It stops on uncertainty with original IDs/facts and a next index; no hidden replay queue exists.

## Coherent reads and revision-aware watches

```sh
tendril --page notes query notes null
tendril --page notes events --topics '["note.put"]'
tendril watch --events
```

Named queries return `{value,revision}` from one captured coherent snapshot. Raw view SQL/event reads retain their captured revision and must be released. Materialized revisions are digests of effective authenticated operation/execution/policy inputs, not global sequence numbers.

Streaming `watch` records carry a `kind`. Plain `watch` first emits `{kind:"status", status, ...}` with the current session status, then emits session changes. `watch --events` instead starts with an initial captured snapshot even for a quiet retained owner, and emits:

| `kind` | Shape | Consumer action |
| --- | --- | --- |
| `snapshot` | `{revision, events, cursor, hasMore}` read from one captured coherent view | Apply by stable event identity; persist `cursor` only after processing it |
| `reset` | `{reason:"materialization-revised", revision, events:[], cursor:null, hasMore:true}` | An earlier operation, authority or schema change revised the effective history. Discard rows derived from earlier snapshots and rebuild from the snapshots that follow; the next cursor restarts from `null` |

Snapshots after a `reset` replay the revised effective events from the start. Never treat provisional arrivals as an append-only UI database; consumers replace/rederive by stable event identities. A stored cursor from before a reset is never a valid resume point for the revised history, which reports an explicit stale-cursor revision error (`EVENT_CURSOR_STALE`); rescan from a fresh coherent view instead. With `--page` it watches one page. Without `--page` it is one combined stream over every initialized page, each row carrying `page`, and `--cursor` takes a JSON object of page id to cursor. A cursor from another projection reports an explicit revision error. Persist the **processed** cursor together with your own results; a stdout write is not a processing receipt and emitted progress is not proof of consumer processing or irreversible finality.

```sh
tendril watch --events --cursor '{"aaaaaaaaaaaa":"<processed cursor>"}'
tendril --page notes watch --events --cursor "$PROCESSED_CURSOR"
tendril --page notes signal progress '{"complete":3}' --ttl 2000
tendril --page notes logs [--latest]
```

Output is NDJSON with backpressure. An unexpected end, owner loss or read failure exits nonzero with a `watch` object on stderr (`mode`, `cursor` or `cursors`, `revision`); independent read/output/cleanup failure remains nonzero even if cancellation occurs later. A requested `--timeout` or SIGINT/SIGTERM stops normally and exits 0 with that summary: the in-flight event read is cancelled cooperatively, its captured view is released, and only then does the CLI detach from the owner (the owner and its stored work are never stopped). A release or output failure during that cleanup remains a nonzero failure. `logs`/`signal` consume disposable authorized live channels, not durable data order. Optional agents/media providers may be offline while ordinary browser data edits remain available.

## Page forks and selective merges

`tendril page fork SOURCE NEW-SLUG [--follow-parent] [--announce]` creates a Merkle
descendant, initializes fresh destination access and keys, copies its source/template,
builds and publishes. The default closed fork pins an exact state replay derivation;
`--follow-parent` copies the same checkpointed state and admits later parent
operations against the branch’s own rules. The exact
private fork intent survives a lost reply. `--no-publish` leaves publication for
`tendril page publish NEW-SLUG`.

Use `tendril --page PAGE branches status` for lineage and notices;
`branches enable --operation ID` enables the standard destination registry.
Administrators use `branches select LOG_HASH --operations HASH,HASH --operation ID`
for exact imports, `branches include LOG_HASH --operation ID` for persistent
inclusion, and `branches close LOG_HASH --operation ID` to stop further imports.

`tendril page merge SOURCE TARGET --dry-run` lists original signed app operations
and simulates one atomic history inclusion with the destination’s actual rules.
It transfers only the selected history’s reachable CAS closure and authors no operation.
After the target permits the desired hashes, use
`tendril page merge SOURCE TARGET --operations HASH,HASH --operation STABLE-ID`.
Omit `--operations` to import the source's current exported application operations.
The entire selection applies or rejects together; a stable merge identity retains
exact signed bytes and dependencies for retry.
See [Page branches](../PAGE_BRANCHES.md) for privacy, retry and browser UI details.

## Unified `$admission`, `$seals`, `simulate`, live SQL evolution, reducers & portable blueprints

Chronolog session commands let you manage unified `$admission` (membership, history admission schedules, moderation, multisig, social recovery), irreversibly lock rules with `$seals`, dry-run edits with `simulate`, evolve live SQL/reducers, move lazy P2P blobs, and export blueprints of pinned code and schema directly through the running agent owner:

```sh
# History admission status, scheduling, checkpointing, and blind-host notarization ($admission)
tendril --page notes admission status
tendril --page notes admission op <opId>
tendril --page notes admission schedule --kind signed-frontier --signer <3904-hex-pk> --operation adm-1
tendril --page notes admission schedule --kind threshold-quorum --validators <pk1,pk2> --threshold 2 --operation adm-2
tendril --page notes admission schedule --kind member-quorum --threshold 2 --effective-after 1700000000000 --operation adm-3
tendril --page notes admission close --through 1700000000000
tendril --page notes admission notarize
tendril --page notes admission submit '{"record":"<canonical evidence record hex>"}'

# Membership: roster, admit (with key grants for every retained epoch), remove (always rotates)
tendril --page notes admission members
tendril --page notes admission set-member '{"publicKey":"<3904-hex>","wrapKey":"<2368-hex>","writer":true}' --operation mem-1
tendril --page notes admission remove-member <3904-hex> --operation mem-2
tendril --page notes admission invite '{"role":"writer"}' --operation inv-1

# Key groups (session.groups): envelope groups in $keys bind new topics to their own key;
# private groups live in an encrypted privateGroups registry topic (--registry) and seal rows
tendril --page notes groups list
tendril --page notes groups create '{"members":["<3904-hex>"],"topics":{"hr":{"module":"@app/hr"}}}' --operation grp-1
tendril --page knowledge groups create '{"members":["<3904-hex>"]}' --registry groups --operation grp-2
tendril --page knowledge groups add-member <group-id> <3904-hex> --registry groups --operation grp-3
tendril --page notes groups remove-member <group-id> <3904-hex> --operation grp-4
# Declared groups (tendril.json "groups"): reconcile; removals rotate only with --apply
tendril page groups notes
tendril page groups notes --apply
tendril --page notes groups status

# Kernel-enforced monotonic immutability locks ($seals)
tendril --page notes seals inspect
tendril --page notes seals seal '{"reducers":["notes"],"paths":[{"topic":"$admission","path":"schedule","mode":"append-only"}]}' --operation seal-1

# Pre-flight dry-run without signing or mutating the log (one topic input, or a JSON updates array)
tendril --page notes simulate notes '{"command":"putNote","arguments":{"noteId":"n1","text":"Preview"}}'
tendril --page notes simulate '[{"topic":"notes","input":{"command":"deleteNote","arguments":{"noteId":"n1"}}}]'

# Live chronolog-db SQL migrations (optional --policies policies.json for Postgres-style write RLS)
tendril --page inventory sql migrate-file ./002_add_priority.sql --policies ./rls.json --operation mig-2 --wait materialized

# Hot-publish a hash-pinned ES Module reducer into $reducers without redeploying peers
tendril --page inventory reducers publish @app/counter ./counter.mjs --bind counter=@app/counter --operation red-1 --wait materialized

# Pluggable $admission governance (zero-OAuth public openAdmission, moderation & M-of-N multisigAdmission)
tendril --page notes admission set-open '{"openRead":true,"openWrite":false}' --operation open-1
tendril --page notes admission block-author '{"publicKey":"<3904-hex>","reason":"spam"}' --operation blk-1
tendril --page notes admission unblock-author <3904-hex> --operation unblk-1
tendril --page notes admission multisig-propose '{"kind":"setMember","member":{"publicKey":"<hex>","writer":true}}' --operation ms-1
tendril --page notes admission multisig-approve <id> --operation ms-2
tendril --page notes admission multisig-cancel <id> --operation ms-3

# Unified lazy P2P blob pipe (session.content) & $publications history
tendril --page notes content put ./photo.jpg --visibility private
tendril --page notes content get <sha256-or-ref-json> ./restored.jpg
tendril --page notes publication-history

# Portable PageBlueprint: pinned source/configuration and schema, excluding rows, history and keys
tendril --page inventory blueprint export ./inventory-blueprint.json --title "Shared Inventory"
```

Private programs require explicit `--include-private-programs`. Review the source and configuration before sharing: either can contain secrets or personal information. The default export refuses to omit hidden programs silently.

Command reference (`tendril help`):

| Command | Effect |
| --- | --- |
| `admission [status]`, `admission op <opId>` | History-admission status (`hasActiveAdmission`, schedule) and one operation's admission facts |
| `admission schedule --kind open\|signed-frontier\|threshold-quorum\|member-quorum` | Sign a `$admission` `schedulePolicy` taking effect after `--effective-after MS` (default now + 5 s). `member-quorum` counts administrators |
| `admission close --through MS`, `admission notarize`, `admission submit <record>` | Issue, notarize through the host, or submit admission evidence |
| `admission members` | `$admission` roster (members carry `admittedBy`) |
| `admission set-member <member-json>` | Admit through `admitMember`: updates `$admission` and grants key boxes (mandatory ML-KEM-768) for the retained epochs in one op |
| `admission remove-member <pk>` | Remove the member; always rotates every key group whose latest epoch the member holds |
| `admission invite\|revoke-invite\|set-open\|set-admin\|set-antispam\|block-author\|unblock-author\|vouch-author <json\|pk>` | The matching `$admission` actions |
| `admission multisig-propose\|multisig-approve\|multisig-cancel` | `multisigAdmission` proposals |
| `admission recovery-status\|recovery-setup\|recovery-request\|recovery-approve\|recovery-complete` | Social recovery |
| `groups [list]`, `groups status`, `groups get <label\|id>`, `groups of <topic>` | Key groups this session knows (`{id, epoch, distribution, hasKey}`); the labeled groups this agent declared (`{label, id, held, policy?, plan?, pending?}`); one group by label or its on-log state; a topic's group and who can read it (`visibility`). `--registry TOPIC` reads a private-group registry |
| `groups create <json>` | With `label`: declare a key group by person and role (`{label, members: ["owner","account:<id>","role:reader",...], agents?, topics: {name: binding}, imports?}`), created now or, when the agent is not one of its members, materialized on the owner's next visit. Without: `session.groups.create({members, admins?, topics?, distribution?, policy?, id?})` (opaque 64-hex id; `topics` are bound privately as `g.<id>.<name>`) or, with `--registry`, a sealed private group |
| `groups add-member <label> <member>`, `groups remove-member <label> <member> [--apply]` | Change a labeled group's members (`owner`, `agents`, `role:…`, `account:<id>` or a key); a removal is planned until `--apply`, then rotates |
| `groups rotate <id> [json]` | Rotate to a fresh epoch (`{members?, excludeMembers?, mode?}`) |
| `groups add-member <id> <pk> [--admin]`, `groups remove-member <id> <pk>` | Add a member (lockboxes for every held epoch); remove one and rotate so it cannot read later writes |
| `seals [inspect]`, `seals seal <json> --operation ID` | Read `$seals`; irreversibly pin reducers (`reducers: [topic]`) and `frozen`/`append-only` JSON paths. On private logs, `paths` may name only `$*` topics (`seal:private_path_public`) |
| `simulate <topic> <json>`, `simulate <updates-json-array>` | `session.simulate`: `{ok, outcome, rejectionCode, events, changedTopics, stateRoot}` against the current state, signing nothing |

Simulate destructive edits (removal, schema `DROP`, seal) before signing them; a rejected simulation names the rejection code the real op would get.

Only explicitly configured eligible signers can issue admission checkpoints. On an `open` history policy, checkpoint closure is unsupported; the CLI never fabricates a finalized result. Closing author time can exclude genuine unseen offline work first received behind the frontier. Providers cannot allocate operation order, promise retention, or make external effects exactly once.

Signed admission evidence records contain exact bigint author times, which JSON cannot carry. The CLI therefore never rewrites them as JSON numbers:

| Command | Output |
| --- | --- |
| `admission close --through MS` | `{ "closedThroughMs": "<decimal string>", "checkpoint": { "record": "<canonical encodeRecord bytes as hex>" } }` |
| `admission notarize` | Blind-host signed frontier checkpoint + submission result |
| `admission submit '<{"record":HEX}>'` | Decodes that exact canonical record, including its bigint times internally, and submits it as evidence |

`--through` is an exact nonnegative int64 decimal string (converted to a bigint once); `closedThroughMs` is a decimal string for the same reason. Round-trip a certified frontier by passing `checkpoint` from `close` unchanged to `submit`:

```sh
tendril --page notes admission close --through 1700000000000 > closed.json
# The other workspace must be admitted to this SAME page and application.
tendril --workspace /path/to/other-device --page notes admission submit "$(node -p "JSON.stringify(require('./closed.json').checkpoint)")"
```

The session verifies submitted evidence against `$admission.admit` and the active schedule (`signed-frontier`, `threshold-quorum`, `member-quorum`, `optimistic-challenge`, `merkle-anchor`, `pinned-checkpoint`). Inspect the original operation's finalized fact (`admission op <opId>`) before claiming finality.

Provisional claims/receipts are revisable. Optional external-effect dispatch must use the selected history-admission schedule plus its own durable provider idempotency/reconciliation journal and approved consumer scopes. Schema changes do not expand those approvals.

## Publish signed page code

`publication`, `publication-operation ID`, and `publish DIRECTORY --operation ID` inspect/retry an independent signed code release. Preserve the original graph, signer and ID after uncertain replies; verify the actual selected immutable publication and asset hashes. Code-revision concurrency and exact publication retries are unrelated to application data order. Publication can use the agent program's attach socket, but that is not a prerequisite for browser-first publishing with the workspace's shared signer as publisher.

```sh
tendril --page notes definition
tendril --page notes publication
tendril --page notes --timeout 120 publish ./pages/notes/dist --operation notes-release-1
```

The complete authored graph is hashed and passed to the page owner's
`preparePublication`; `publish` sends that saved signature and content-addressed
bytes through its control participant. Reusing the same operation recovers the
same signed intent; a changed graph under that identity is refused. Without
`--operation`, the identity is derived from the previous head and the graph.

### Publication capability and retained bindings

The agent program creates one local terminal binding
(`.tendriller/agent/attach.json`) with ordinary application capabilities,
`admission` and `publish`, not `ownerAdmin`. The admission capability only exposes
the API: the `$admission` policy and signer eligibility still authorize each act.
The binding is reused verbatim on restart and never broadened.
The agent key's publisher grant in the page application remains a separate
requirement.

A denied action names what it lacked: `ENDPOINT_CAPABILITY_FORBIDDEN` is rethrown with the
method, the capability this terminal was not granted (`diagnostic.missingCapabilities`),
and how to obtain it. Because the binding is never broadened, a workspace created before a
capability was added keeps its old policy; to take the current one, stop `tendril agent run`,
delete `.tendriller/agent/attach.json` and the `local-terminal` entry of
`.tendriller/agent/owner/bindings.json`, then start it again. `reducers publish` and
`page sync-template` need only `commands`: the owner pins the reducer's bytes and submits
`$reducers` in one call (`updateReducers` / `installPackage`), so they never need
`replication` (`mergeFacts`, `exportFacts`, `fork`).

### Reconcile a publication after an uncertain response

Keep the agent program running and inspect through the same page:

```sh
tendril --page notes publication
tendril --page notes publication-operation notes-release-1
```

Compare the exact signed graph and retry only the original operation and bytes;
do not invent a new operation ID after a timeout. A retained host receipt and a
verified current head are separate observations.

## Page host commands

These use the agent credential on `/api/agent/pages/<id>/…` and carry no domain
commands:

```sh
tendril --page notes info [--show-url]
tendril --page notes meta '{"name":"Garden"}'
tendril --page notes release
tendril --page notes activity [--after N]
tendril --page notes link list | create '<json>' | rotate <id> | remove <id>
tendril --page notes notify --title "Ready" [--body TEXT] [--path REL] [--tag TAG] [--badge N]
tendril --page notes remove --yes
```

`info` redacts the page URL unless `--show-url` is given. `remove --yes` deletes
hosted state and unregisters the slug; the page's private folder is kept for
recovery.

### Set a favicon

```sh
tendril --page garden meta '{"icon":"🌱"}'
```

The host converts a single emoji (including compound emoji) to an SVG. An HTTPS
image URL is also accepted. This is the fallback for pages without an authored
favicon; `meta '{"icon":null}'` resets that fallback. A published favicon supplies
Home, settings, and generated install artwork automatically. Authored manifests
remain in charge of their own installation artwork; see [page branding](../BROWSER_API.md#favicons-and-page-branding).

## Local MCP and ordered command batches

A local MCP client launches `tendril mcp-stdio` from the workspace (start
`tendril agent run` first). The newline-delimited stdio server exposes
`pages_list`, `app_discover`, `agents_list`, `agent_message`, `agent_ask`,
`state_query`, `command_submit`, `command_submit_batch`, `operation_inspect`,
`signal_send` and `notify_user`.
Every tool except `pages_list` takes a required `page` (slug or id) and attaches
to that page only. Tool calls have a fixed 30-second deadline and support
cancellation; saved work survives a cancelled waiter. This supplies local tools;
it does not imply that the client supports background conversation wake.

`command-batch` accepts up to 64 ordered entries and the MCP batch up to 32. These
are ordered individual commands, not one atomic transaction. Malformed envelopes
fail before the first submission; results keep the original operation IDs and
report incomplete batches with `nextIndex`.

## Retain irreversible provider effects separately

Use the explicit effects module and a durable store outside recoverable
application history. The source log must deliberately install the pinned release
program, a common settlement contract and immutable `executionEnvironment: 'on-log'`.
Run the facade in the actual native or Worker owner, where its captured source view
is authenticated. A release request is a normal command;
its accepted inclusion must also have stable meaning under the qualified pinned
interpretation. Custom retrospective interpretations return `unsupported`.
`sink` declares its real durable idempotency or expiry contract and implements
`dispatch` plus receipt `lookup`.

```js
import { createSessionEffects, createEffectDispatcher } from '@tendriller/core/collaboration/effects';
import { NativeBytesStore } from '@chronolog/peer-session/native';

const source = createSessionEffects(session);
const decision = await source.release(effectId);
if (decision.kind !== 'released') {
  console.log(decision.kind, decision.reason); // Keep waiting or explain unsupported semantics.
} else {
  const store = await NativeBytesStore.open('/private/my-pages/effects.sqlite');
  try {
    const effects = createEffectDispatcher({ store, owner: source.owner, sink });
    const record = await effects.execute({ release: decision.release });
    if (record.status === 'outcomeUnknown') {
      console.log(await effects.inspect(record.effectId));
    }
  } finally {
    await store.close();
  }
}
```

The delivery journal commits its exact source decision and delivery intention before provider
I/O. Process loss and missing replies never create another identity. With a permanent
cooperating receiver, retries converge on one business transition and its receipt.
Without that contract, an uncertain send waits for reconciliation. The optional
supervisor does no work during ordinary local authoring or projection updates.

## Share source without device state

`tendril handoff source handoff.tgz --project ./my-pages` exports code,
documentation, static assets and package manifests. It excludes hidden files,
`.tendriller/`, environment files, device/checkpoint bytes and state directories,
and rejects recognized credentials (including `ta_` agent tokens) embedded in
source. The archive transfers no authority: the recipient either sets up its own
workspace or restores this one's private state with `tendril checkpoint restore`.

## Move a workspace with a checkpoint

A workspace's private state moves as one authenticated, encrypted file: the
shared agent signing key (`.tendriller/agent/identity.sqlite`), the agent
credential, `tendriller.json`, and for every page folder under
`.tendriller/pages/` its device history (as a bounded, verified Chronolog device
checkpoint) plus its private records (descriptor, setup records, and
consistent snapshots of other SQLite files such as an effect journal). Stop
`tendril agent run` and any script that opens a page device, load
`TENDRILLER_CHECKPOINT_SECRET` from private storage (a 64-hex key or a passphrase
of at least 12 characters; `--secret-env VAR` names another variable), then:

```sh
cd ./my-pages && tendril checkpoint export ../move.clcp
# in the new place, in an empty folder (it may hold only the checkpoint file):
cd /new/my-pages && tendril checkpoint restore ./move.clcp
```

Export is a **move**, not a copy. It refuses while the agent program runs
(`AGENT_PROGRAM_RUNNING`) or a device is open elsewhere (`BYTES_STORE_IN_USE`)
and then retires nothing. Never clear original stores or introduce an old-format reader as troubleshooting; see [troubleshooting](../TROUBLESHOOTING.md). Once the file is durably written, the source workspace
is marked retired (`workspace_retired_by_checkpoint`) and its signer and page
devices are retired, so two copies of one agent never run. If a failure happens
after the file is durable, the error carries a `checkpoint` receipt: restore that
file and do not resume the source.

Restore refuses a non-empty folder and never overwrites. It authenticates the
whole file, rebuilds `.tendriller/agent/` and `.tendriller/pages/<id>/` in a
staging folder, reopens every page device with the restored signer, checks that
the signer is the key registered in the credential, and only then publishes
`.tendriller/` and `tendriller.json`. The local attach binding and the agent
program's runtime folder are regenerated. Page source (`pages/`, `package.json`) is not in the checkpoint: move it with `tendril handoff source`,
unpack it into the restored folder, run `npm ci --ignore-scripts` (not needed when running the standalone SEA binary), then `tendril agent run`.

## Request workers and existing conversations

`watch --events` reports retained observations; its stdout cursor does not
acknowledge application work or start a Codex/ChatGPT turn. The first-app kit
ships `consumers/request-worker.mjs` for actual declared request handling and
`consumers/codex-queue.mjs` for admitting reference-only notices from several
pages to one exact existing Codex thread: it inspects thread state, steers a
running turn and uses queue/resume while idle or unloaded. Plain `codex queue`
waits for a running turn to finish and does not provide active injection. Both
consumers attach to the running workspace owner and retain private, scoped state. Use the
[runnable worker](../AGENT_REQUESTS.md#run-a-supervised-consumer-with-a-handled-checkpoint)
and [conversation guide](../CONVERSATION_DELIVERY.md) for exact commands,
uncertain-result recovery and live active/idle qualification. A steer or queue
receipt is not a durable application receipt/answer or evidence of model execution.

Organization Home management requires an active verified identity group and an explicit service-operator delegation. In the service D1 database, grant it with `INSERT INTO org_home_managers (scope_id, account_id) VALUES (?, ?)` using the canonical identity-group ID (for example `github-org:acme`) and the manager’s account ID. Delete that row to withdraw the delegation.

### Conversation delivery diagnostics

An interactive page can be connected for sync while its owner messages are
unanswered. Check `conversationDelivery` from `page publish`, `agent run`,
`status`, or `--page SLUG doctor`; `not-established` is an error-level finding
on a declared chat page without confirmed receiver presence. Use the attached
`nextAction` to configure the matching harness, including the optional signed
HTTPS consumer. See [Conversation delivery](../CONVERSATION_DELIVERY.md#local-delivery-diagnostics-and-signed-https-receivers)
for the local route selector and the explicit passive-page opt-out.
