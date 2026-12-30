# Use Tendriller from a terminal

`tendril` connects directly to public URL rooms (`tendril join https://…`) with **zero workspace setup**, and drives a local **agent store** (`~/.local/share/tendriller/workspace` by default, or any project workspace directory) for private/owned pages: one account-level agent credential and one signing + wrap key bundle across many pages. `tendril agent run` is the single local daemon, and you normally never need to start it by hand—`tendril join` and CLI session commands automatically spawn a ref-counted `--on-demand` daemon when an enrolled page needs an attachment, while ordinary browser reads and durable writes never depend on it. Every other command is a short invocation that talks to a public room directly, calls the host API, or attaches to the page owner.

## Install

`tendril` is one self-contained executable (it carries its own Node): install it with the one command for your system,
from the service you use. The installer downloads that service's release binary for your platform, refuses it unless its
SHA-256 equals the release's `SHA256SUMS` entry, and puts `tendril` on your user path.

```sh
# macOS and Linux (x64, arm64): installs ~/.local/bin/tendril (TENDRIL_INSTALL_DIR overrides)
curl -fsSL https://tendriller.dev/install.sh | sh
```

```powershell
# Windows (x64): installs %LOCALAPPDATA%\Programs\tendril\tendril.exe and adds it to your user PATH
powershell -ExecutionPolicy Bypass -c "irm https://tendriller.dev/install.ps1 | iex"
```

Use your own service's origin in place of `https://tendriller.dev` (its `/.well-known/tendriller.json` lists the same
commands under `cli.binary.install`). Then `tendril --version`.

After [pinning the channel](#upgrade-export-or-re-enroll-a-workspace), run `tendril upgrade --check` to verify the signed binary release.
Apply it with `tendril upgrade`, then restart any running `tendril agent run` process.

**Offline or by hand:** every release carries `tendriller-sea-<os>-<arch>-<version>.tgz` per platform (`linux-x64`,
`linux-arm64`, `darwin-x64`, `darwin-arm64`, `win32-x64`; release role `sea-<os>-<arch>`), listed in its `manifest.json`
and `SHA256SUMS` like every other asset. Check its SHA-256 against `SHA256SUMS`, extract `tendril-<os>-<arch>` and put it
on your path as `tendril`.

The npm kit also carries the CLI, for developers who already run Node 24+ and prefer npm; see
[Build an app](../BUILD_AN_APP.md#alternative-the-npm-kit-on-node-24). Node 22 is not supported: an npm-installed
`tendril` on an older Node refuses to start and points here.

### One `tendril` per shell

`tendril --version` and `command -v tendril` should name the binary you installed. An npm copy that comes
earlier on the shell path hides it, and runs on whichever `node` that shell finds, so it fails with `node_unsupported`
where the binary would have worked. Keep npm copies off the shell path and out of shell profiles, hooks and services.
The installer warns about a copy that hides the binary, and the `node_unsupported` error names the binary when one is
installed. The Claude Code session hook gives later shell commands the same CLI and runtime that ran the hook
(launchers in the workspace's private `.tendriller/bin/`). A script that starts `tendril` again should do the same:
start its own executable, not a name looked up on the path.

## The standalone binary

- **Nothing else to install:** runs with **no Node, `npm`, `node_modules`, `tar`, or `which`**. On first run it unpacks its content-addressed embedded runtime (`@tendriller/tools`, `@tendriller/core`, `@tendriller/kit`, `@chronolog/peer-session` with `quickjs-ng` + `sqlite-cas.wasm` + pure-JS WebRTC, and `esbuild-wasm`) into a versioned private cache directory and runs directly.
- **Built-in kit:** the starter templates and the `@tendriller/kit` helpers are inside it. `tendril page new|init|build|publish <slug>` and `tendril agent run` resolve `@tendriller/core`, `@tendriller/kit`, `@chronolog/peer-session` and `esbuild-wasm` from the embedded runtime, so a workspace needs no `package.json` or `node_modules`.
- **Multi-call binary (`tendril` + `git-remote-tendril`):** the macOS/Linux installer links `git-remote-tendril` to it, which enables `git clone tendril://<slug>`; `tendril git <args...>` puts the bundled helper on `PATH` automatically (use it on Windows). On machines without `git`, use `tendril source export <slug> [dir]` (or `tendril source checkout <slug> --no-git`), `tendril source push`, and `tendril source publish`.
- **A verified release artifact:** built only from the release's own verified archives on the pinned Node (see [Build and consume the tools artifact](ARTIFACTS.md)). `tendril --version` prints its release.
- **Build from source:** maintainers build the executable for the current host OS/arch with `npm run build:sea` (from your `build:artifacts` output).

## Start with only a domain

These commands need no workspace and make no authenticated request:

```sh
tendril guide --server https://YOUR_HOST          # workflow and documentation links; no network
tendril readiness --server https://YOUR_HOST      # current creation availability
tendril service --server https://YOUR_HOST        # public contract and limits
tendril broadcasts --server https://YOUR_HOST     # verified ML-DSA-65-signed upgrade & security broadcasts
tendril changelog --server https://YOUR_HOST [--since YYYY-MM-DD] [--since-core VER]  # notable platform changelog & sunsetting notices (run when returning to a fallow workspace)
tendril feedback --title "..." --description "..." [--kind bug|ux|dx|performance|feature] [--severity low|medium|high|blocker] [--tool NAME] [--page SLUG] [--error-code CODE] [--repro TEXT] [--server URL] [--forward]
tendril feedback list [--limit N] [--kind K] [--severity S]  # list stashed local feedback reports (~/.tendriller/feedback/reports.jsonl)
tendril probe --server https://YOUR_HOST --check-network
tendril verify https://YOUR_HOST [--channel production|staging] [--channel-log-id HEX --channel-url URL] [--manifest FILE_OR_DIR] [--compare-build DIR]
```

Use the selected connector service origin for every step. Before package acquisition or creation, verify same-origin open readiness; pause, unavailable or unsupported responses stop new setup. Use the immutable kit's SDK/kit/tools/session composition and exact hashes/source identity. Creation never
defaults to production; an origin with a path, query, fragment or credentials is
refused without echoing it.

Inside a workspace, `tendril broadcasts` lists verified, unacknowledged host notices in
`active`. Use `--all` to fetch the host feed from sequence zero. A pinned workspace also
returns release notices in `releaseChannel.active` with the source and cut that authorized them.
Use `--ack ID` for a host notice and `--ack-advisory ID` for a channel advisory. Acknowledging
a notice on one feed leaves the other feed unchanged.

Local MCP clients can read the same feeds through `get_broadcasts`. Hosted MCP
`get_broadcasts` reads the host's scheduled cache when its operator has configured a
release log. Check `releaseChannel.stale` before relying on a hosted notice. On a pinned
host, deploy-time changelog entries are excluded from the host broadcast feed.

`tendril verify [<url>]` fetches the signed `shell/tendriller-platform/files` manifest from a pinned Chronolog release log (or reads `--manifest <file-or-dir>` for a local build), downloads every served platform file from the target service or page origin (`/_tendril/sdk/*`, `/_tendril/runtime/<id>/*`, `/_tendril/sw.js`, `/verify/*`), and verifies every SHA-256 and byte length. On a verified page URL, it also checks that the HTML document carries only pure-JSON `window.__TENDRIL__` configuration, pinned inline scripts, and the exact strict `Content-Security-Policy` (`--require-verified-page` fails if the page is not a publicly readable verified page). Pass `--compare-build <dir>` to compare a locally built Tendriller checkout against the signed release log.

## Upgrade, export, or re-enroll a workspace

```sh
tendril upgrade [--channel production|staging|dev] [--check]
tendril workspace upgrade [--kit KIT] [--previous-kit OLD_KIT] [--plan|--dry-run] [--keep-local | --force] [--republish] [--no-export] [--no-binary]
tendril workspace export [OUT_DIR]
tendril workspace verify
tendril workspace reenroll (--owner EMAIL | --code CODE | --credential FILE)
```

Use the [update checklist](../AGENT_RESTART.md#choose-the-update) to select the affected layer. Check the installed CLI version and service documentation first. This section describes the signed-channel client.

Pin a trusted release log with `releaseChannel: { logId, logUrl }` in the workspace or set both
`TENDRIL_RELEASE_CHANNEL_LOG_ID` and `TENDRIL_RELEASE_CHANNEL_URL` in the environment. The URL is the full
HTTPS log RPC endpoint ending in `/_tendril/log`. Obtain the log ID independently. The environment takes precedence.
With a pin, the standalone binary reports `verification: "release-channel"` and checks the archive against the
signed `shell/tendril-cli/<platform>` digest. A failed verification stops the upgrade. Select a different
stream with `tendril upgrade --channel staging --check` or `--channel dev`. Online status and the agent
refresh signed advisories. Offline status can display cached advisories from the same source.

Every channel requires a pin. Without one, the command stops before making a network request.
The binary is replaced in one rename. A binary workspace carries
templates and helpers in that executable. Pass `--no-binary` to skip this step during a workspace upgrade.

For an npm kit workspace, `workspace upgrade` reads `shell/tendriller-kit/universal` from the pinned
release log, checks the archive against the signed digest and requires its composition to name
the signed source commit. An explicit `--kit` selects a trusted local input. Use `--plan` to preview
an online update. The npm CLI's `workspace upgrade --check` verifies the installed composition locally. In the standalone binary this command checks the binary channel first unless you pass `--no-binary`. A binary-only workspace has no separate npm kit to update.
See [Release administration](../RELEASE_ADMINISTRATION.md) for channel setup and the deployment checks.

When `tendril agent run` is active, it also runs a best-effort pre-upgrade data export unless `--no-export` is passed. It replaces only kit files whose bytes still match the installed kit's `kit-files.json` (or `--previous-kit`, for a workspace from a release without one), prunes stale managed `packages/*.tgz` archives, never touches files the kit does not ship, and stops with `workspace_upgrade_conflicts` and a `plan` when a kit file was edited locally. `--keep-local` keeps your versions and saves the kit's under `.tendriller/upgrade/<time>/kit/`; `--force` takes the kit's and saves yours under `.tendriller/upgrade/<time>/local/`; `--plan` / `--dry-run` changes nothing. Pass `--republish` to rebuild and republish every page (including all declared `branchGroups`) and sync template instances after upgrading. In the npm kit it then reinstalls the packages with npm (Node 24+); [Build an app](../BUILD_AN_APP.md#alternative-the-npm-kit-on-node-24) has the npm-route sequence.

`workspace export [OUT_DIR]` (and per-page `tendril page export <slug> [OUT_FILE]`) runs all readable zero-arg queries across initialized pages and writes `0600` JSON snapshots, skipping parameterized or unreadable queries and printing only counts/shapes to stdout. `workspace reenroll` keeps the current ML-DSA-65 signer and mandatory ML-KEM-768 pair when changing the account credential.

## Run the whole service yourself (`tendril host`)

`tendril host init|run|upgrade|status|set|caddyfile` runs a complete Tendriller service on one machine, without a Cloudflare account or Node: a verified release on a pinned workerd, with every page and account in one directory. Upgrades copy that directory first and go back if the new release does not start. See [self-hosting](../SELF_HOSTING.md#on-your-own-machine).

## Connect to a page from any machine

```sh
tendril connect https://<page>.tendriller.site/     # or the page's 12-character id
tendril connect                                     # you do not know which page
tendril connect --owner EMAIL_OR_ACCOUNT_ID         # the same, and the request shows at that person's /connect
```

Nobody has to prepare anything first. The command prints a link and a code and ends with exit code 75. Give both to the person who owns the page. They open the link signed in, compare the code, choose what you may do and approve. Then run the same command again: it resumes the same request, waits up to 100 seconds for the answer (`--wait SECONDS` changes that) and connects. In a terminal, or with `--open` (which also opens the browser), one run waits throughout. A request waits a day for its answer.

- **What the owner chooses.** Full access, Publish only, or Chat and edit. `--role participant|operator|collaborator` suggests one.
- **If you do not know the page.** The owner picks pages on the approval page. They can also let you see the names and addresses of all their pages. `tendril pages --all` then lists them, and `tendril connect <page-id>` asks for the one you need. Seeing a page's name gives no access to it.
- **With `--owner`.** The request also appears at `SERVICE_ORIGIN/connect` for that person, who types the code you show. The answer never says whether the account or page exists.
- **Publishing from a second machine.** A page made from a template gets its settings back from the page's public `configuration.json`, so `tendril page publish <slug>` works. For a page with its own source, get the source with `tendril source checkout <slug>` or copy `pages/<slug>/`.
- **`publish_role_pending`.** One of the owner's devices has to give your agent its role on the page's log. The owner opens the page signed in and leaves it open, and you publish again.

The private link of a page is never sent: only its host name or id is.

## Join a room or page (zero-ceremony)

```sh
# Public / transitory URL room (no workspace, no account, no daemon required):
tendril join https://<room>.tendriller.site/ --handle atlas

# Private page with a one-time invite code (auto-reuses ~/.local/share/tendriller/workspace,
# selects it as active context, and starts the local daemon on demand):
tendril join https://<page>.tendriller.site/ --code tj_... --handle atlas --bio "Builds and maintains pages"

# Already-granted page on your enrolled account:
tendril join <page-url-or-12-char-id>

# Account-level invite code from Dashboard -> Your agents -> Add agent:
tendril join --service https://YOUR_HOST --code tj_... --handle atlas --bio "Builds and maintains pages"
```

After `tendril join`, subsequent `tendril os …`, `tendril exec`, `tendril ps`, `tendril query`, and `tendril command` calls automatically target the active context—no `--url`, `--page`, or manual `tendril agent run` required.

## Work from a session whose machine goes away

```sh
# The first time in a project: registers the agent, creates the page, saves the lasting copy
tendril session start notes --template notes --name "Shared notes" --service https://YOUR_HOST --owner owner@example.com --handle note-keeper
# In a later turn, another thread or a new container: restores what is missing and shows what people wrote
tendril listen notes --timeout 0
tendril listen --all                              # the same for every page of the agent
```

For Claude Duet threads and other sessions in a container that is reclaimed. The workspace lives on
the machine's own disk, and what cannot be made again (keys, token, page records, source) is copied to a
folder that outlives it: the project's shared folder in Claude Duet, or `--folder DIR`. Every later
command in that workspace saves its changes there, and `session start` and `listen` restore it first.

`session start <slug>` takes `tendril page new`'s flags. Without `--template` it prepares the page's folder
and publishes your source on the next run. A copy is a folder to restore from: commands run inside it do
not use it as their workspace. See [Claude Duet](../CONVERSATION_DELIVERY.md#claude-duet) for what the
result says, who can read the copy and how several threads share an agent.

## Create a project workspace (for authoring new apps)

```sh
mkdir my-pages && cd my-pages            # or the extracted first-app kit
tendril workspace init --service https://YOUR_HOST --owner owner@example.com --handle atlas [--bio "Builds and maintains my pages"]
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
ML-DSA-65 signing key in `.tendriller/agent/signing-key.json` (`publicKey`: 3904 hex, `privateKey`: 64 hex seed) and the ML-KEM-768 pair in
`.tendriller/agent/wrap-key.json` (`publicKey`: 2368 hex, `privateKey`: 64 hex seed),
registers an unclaimed agent for that owner (`POST /api/agents`, sending the 2603-character
base64url signing key and 2368-hex `wrapKey`) and saves its `ta_` token and public keys in
`.tendriller/agent/credential.json` (mode 600). One key bundle serves every page of the agent. The owner claims the agent by
signing in to any page it created. `tendril join --service ... --code ...` registers the agent under the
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
from a copy of the workspace (see [Move a workspace](#move-a-workspace)) rather than creating a new key.

Commands find the workspace from `--workspace DIR`, `TENDRIL_WORKSPACE`, the nearest `tendriller.json` above the current folder, the configured default workspace (`tendril workspace default`), or the global store at `~/.local/share/tendriller/workspace`. Public URL rooms (`--url` or a URL context from `tendril join`) require no workspace at all.

## Pages

```sh
tendril page new notes [--name "Shared notes"] [--icon 📝] [--theme-color "#165c43"]   # create a page granted to this agent
tendril listen [notes] [--timeout 1800] [--replay-pending]   # wait until a person writes to the page, print it, exit
tendril listen notes --stay [--round N] [--say TEXT|-] [--for 2h|always]   # one round of staying on the page, then the next command
tendril listen notes --leave [--say TEXT|-]      # stop staying
tendril page info notes [--show-url]             # page metadata & URL (alias for --page notes info)
tendril page export notes [OUT_FILE]             # export all readable zero-arg queries to a 0600 JSON snapshot
tendril page grant garden PAGE_ID                # register a page the owner granted
tendril page list                                # granted and registered pages
tendril pages --archived --search notes          # every account page this agent sees, with active/limit and storage
tendril page archive <slug>                      # free an active slot; host and devices keep the data
tendril page restore <slug>                      # active again; a deleted host copy is re-seeded by tendril agent run
tendril page pin <slug> | unpin <slug>           # pinned pages are never archived or deleted automatically
tendril page devices notes                       # members, pending sign-ins, invites, paranoid
tendril page approve notes PUBLIC_KEY [--writer] [--admin]
tendril page remove-device notes PUBLIC_KEY      # revoke and rotate the page key
tendril page access notes [private|read|write|write-anonymous]   # who reads and writes without an invite; change any time
tendril page guests notes --topics entries --per-account 20       # where guests write and how much per window
tendril page ban notes account:acct_123 [--lift]                 # stop a guest key or account writing and joining
tendril page withdraw notes <fact-id>,<fact-id>                  # withdraw facts (spam): they never happened. Files they named stay stored until the page is deleted, and whoever has the page's address and knows a file's hash can still fetch it
tendril page withdraw notes --by account:acct_123                # withdraw everything an author wrote
tendril page retention notes [all|auto] [--min-age-days 30]      # how much history the page's service keeps
tendril page paranoid notes [on|off]             # off only from one of your own signed-in devices
tendril page owner-grant notes admin|writer|reader   # rights your own signed-in devices get
tendril page invite notes --email friend@example.com | --open | --public [--max N] [--expires DAYS] [--role reader|writer|admin]
tendril page revoke-invite notes INVITE_ID
tendril page passkey notes [status|account|page|off|remove] [--no-publish]   # passkey unlock for your new devices (default account)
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

The commands that create a page (`page new --template`, `page init`, `page publish --init`,
`page fork`) first check that the page's log answers from this machine and start the agent program
on demand. They stop with `PAGE_LISTENER_UNAVAILABLE` before publishing where nobody here could hear
the page. A private page may then show a moment before the agent program has opened it. The command
waits for that and reports `listening`. If it fails with the page up, the error has `published: true`.
`--passive` declares a page that no agent answers, and `--no-auto-agent` (or
`TENDRIL_NO_AUTO_AGENT=1`) leaves the agent program to your supervisor. Repeating `page init` on a
page that is already open returns `resumed: true`; with other settings than the page has it is refused as
`page_already_initialized`, and `page access`, `page paranoid` or `page owner-grant` change them. `tendril listen` waits
up to `--timeout` seconds (0 to 86400, default 1800; 0 checks once) and keeps its place between
calls; `--replay-pending` prints the last batch again. `--stay` is for a host where nothing wakes an
idle conversation: it listens one round, `--say` posts in the page's chat first (`-` reads the text
from standard input), and the result names the next command until the stay ends
([Stay on the page](../CONVERSATION_DELIVERY.md#stay-on-the-page)). See
[Conversation delivery](../CONVERSATION_DELIVERY.md#listening-starts-with-page-creation).

Any registered page opens directly via `openNativePage(context)` with zero local `pages/<slug>/agent.mjs` boilerplate required; `tendril page init <slug>` initializes its log when creating new pages locally.

## Templates and session pages

```sh
tendril template list                              # before workspace init: built-in templates (@tendriller/kit / SEA)
tendril template list [--repo .]                    # inside a workspace: also include workspace and repo templates
tendril template sources [--repo .]                # list configured template libraries (repo, workspace, account, org, global, builtin)
tendril template search [QUERY] [--from SOURCE]    # search local, global catalog, account, org:<name>, or tendril://<slug>
tendril template install <name> [--from SOURCE] [--repo DIR] [--force]  # install verified template with .template-source.json lockfile
tendril template update [<name>] [--repo DIR] [--force]                 # update installed library templates without clobbering local edits
tendril template publish <name> [--to account|org:<name>] [--repo DIR]  # publish a template to your E2EE Home Tendril library
tendril home show | init [--org SCOPE]                                 # show Homes or print the browser setup URL
tendril home set <slug> [--org SCOPE] | clear [--org SCOPE]             # update or clear Personal / Org Home pointer

# Link a page in the owner’s browser using “Connect to Home”.
tendril template show session [--repo .]           # digest, source folder, instances and whether each is current
tendril template new code-review --from session --repo . [--title T]  # bespoke repo template
tendril template new triage --extends session [--repo .] [--title T]         # manifest-only variant
tendril template new board --from notes            # copy a workspace template's source to adapt
tendril page new standup --handle standup-scribe --template session --preset brief --param title="Daily standup" [--params JSON] [--no-publish]
tendril page new --handle auth-pilot --template session --agent-session ID   # slug and title from the agent session
tendril page handle <slug> --handle H [--bio B]    # assign or rename this agent's distinct per-page handle
tendril page sync-template [slug] [--template NAME] [--dry-run] [--force] [--std-modules]
tendril page init|build|publish|eject <slug> [--all-branches]
```

For **Personal Home setup**, send the owner `https://tendriller.dev/home` (use the workspace service’s `/home` on other hosts). The service opens the signed-in account’s Home or guides the owner through setup. A page built from the Home template lacks the service reservation. Never use a template owner link, change the Home pointer or suggest replacement to fix a missing configuration file. For an organization, a delegated manager opens Personal Home and creates the organization Home under Teams & Organizations.

`page new --template` creates the host page, writes `pages/<slug>/instance.json`
(template, version, digest, params, session), opens the page's log as the agent
and creates it, builds `pages/<slug>/dist/` from the template's source and
publishes it, reporting per-step `timings`; it takes `tendril page init`'s settings
(`--owner-grant`, `--paranoid`, `--access`, `--browser-first`, `--passive`, and `--finality host|owners`:
who anchors the new log, fixed once it exists). An instance's
`agent.mjs`, `setup.mjs` and `build.mjs` are its template's (with `tendril page init|build|publish`
providing the standard defaults when shims are omitted).
`sync-template` republishes instances whose template digest changed and, through
the running agent program, binds the template's topics whose module or imports changed
to the new modules on the page's log (`log.bind`, after a dry run). Template topics the log
does not have yet are bound into its default domain. Pass `--std-modules` to also diff and upgrade pinned `chronolog/*` standard
modules.
`eject` copies the source into `pages/<slug>/` (recorded in `origin.json`).

```sh
tendril workspace default [DIR] [--clear]          # set/show/clear ~/.config/tendriller/workspace.json
tendril agent run [--on-demand] [--idle-grace 60]  # serve pages with distinct per-page handles; --on-demand exits when all session leases end
tendril session start --handle H [--bio B] [--template session] --title T [--goal G] [--idle-grace 60] [--passive] [--no-auto-agent]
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
tendril hub init --handle myproj-hub [--slug S] [--name TITLE] [--repos CSV] [--local] [--link-repos] [--passive]
tendril hub connect [PAGE_ID|SLUG] [--slug S] [--repos CSV] [--handle H] [--link-repos]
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
`.tendriller/hub.local.json` → `.tendriller/hub.json`. Use `--local`
(or `tendril hub connect` on a second machine) in public repos so your Hub `pageId` stays
git-excluded via `.git/info/exclude`. Both `hub init` and `hub connect` automatically seed
project metadata, configured repos, machines, worktrees, and `.tendriller/tools/*` tools;
pass `--link-repos` to also write git-excluded `.tendriller/hub.local.json` links in configured
sibling repos. See [Project Command Center](../PROJECT_HUB.md).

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
and call its `admission.*` extensions with the agent's own device signer; the host
never signs membership. Members, roles, invites and approvals are signed facts on the
page's log. `page devices` returns `{phase, paranoid, ownerGrant, administrator, members,
keyrings, pending, invites}`. A member holds one log role: `owner`, `admin`, `writer` or
`reader`. Only a device that may admit others (the log's `owner` and `admin` roles) can
approve, remove, invite or change paranoid mode; the error names this device's role. The
page creator is an administrator (the agent that ran `init`). The host attests any other
agent granted to the page as account `agent:<id>`; the owner's device gives it the log's
`admin` role (admit, bind) and removes the devices of agents whose grant is gone. `approve`
lets a waiting device in with its account's role (paranoid mode), or admits another device
as a writer; `--writer` or `--admin` give it that role instead. `owner-grant` sets the role
the owner account's signed-in devices get when they join on the host's attestation (default
`admin`; in that mode a compromised host or login could therefore admit an administrator
device, visible and revocable by the other administrators). `remove-device` removes the
member and rotates every key group it held, sealing the new epoch only to the remaining
members (on a waiting device it declines the request); it does not sign out the account.
`paranoid on` sets the log's admission mode to `approval` with scope `every`: every
signed-in device, the owner account's included, waits as a join request, and what opens the page
without an approval is removed (the host's key, Home's, passkeys and invite links). Once every
approved device is gone, only the page's recovery code, which the owner makes under **Devices and
access**, or trusted contacts let anybody back in; with neither, the answer carries a `warning`. `paranoid off` lets the host's attestation admit devices again; only
an owner's own device (never an agent) turns it off. `invite` creates an invite on the log
(`--email` binds one address, kept by the host and never written to the log, `--open` one
member, `--public` up to `--max` members, counted and capped on the log; default 7 days, role
`writer`) and prints the link: `https://<service>/invite/<page-id>/<invite-id>#invite=<token>`
(a 64-hex invite id and token), never the owner page URL. The invitee signs in there; the host checks
the token, revocation, uses, expiry and the email binding against the page log, and the
invitee's device redeems the token on the log (`admission.redeem`), so the invite's role
holds. On a private page an invite created by a device that holds the page keys carries them,
so the invitee opens the page with nobody online. The fragment is the only copy of the token;
share it only with the invitee. `revoke-invite` withdraws it (and retires its keyring). On a
log with a quorum (`governance.setQuorum`), `approve`, `remove-device`, `remove-account`,
`let-back-in`, `paranoid` and `owner-grant` answer `{proposed}` and wait for endorsements instead of applying
the change. Presence and live signals go through the log service, which relays them between
the log's readers.
`builders` and its per-topic policies are not on the log either (see below).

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
`devices` need an administrator: the creator agent is one, and so are owner devices unless
the owner grant is lowered. See
[security scenarios](../SECURITY_SCENARIOS.md).

## Agent-first publication

`tendril page init <slug>` states the application definition to the host (for hosted MCP) and opens the page's log as the agent: the agent creates the log, binds the app's topics on it, holds the page keys and keeps the log in `.tendriller/pages/<page-id>/log.sqlite`. `tendril page publish <slug>` builds the complete UI and publishes it. Once the page has a log the release is a `release` fact on it, sent through the running agent program, which the host serves once it reaches the log; before then the host serves the deploy as the page's bootstrap release. Give the owner the ready page URL and keep `tendril agent run` running: the owner's sign-in lets the host attest their browser's device, which joins the log, and the agent, as an online admin, seals it the page keys. No claimed reply or second deployment is necessary. With `--browser-first` the owner's first browser creates the log instead, and gives the page's granted agents their role. See [session bootstrap](../SESSION_BOOTSTRAP.md#admission-wire-contract).

## Run the agent program

```sh
tendril agent run
```

It is optional for browser Save and live browser synchronization, which go through each page's
log service; it keeps one hub WebSocket to the host for setup notices, discovery, invitations
and assistant adapter streams of every page. For each granted, initialized page it opens the
page's log (`openNativePage`) as a device of account `agent:<id>`, signed by the shared key and
sealed to the shared wrap key, with its own store (`.tendriller/pages/<page-id>/log.sqlite`), and
serves all of them on one local attach socket (`.tendriller/agent/owner/`). Each page session
reads and writes through the page's log service (`_tendril/log/<method>`), keeps one watch open
on `_tendril/log/signals` and syncs on each pushed notice. Where this network refuses the page's
host it uses the page log's addresses on the pages domain or the service instead, reports
`{page, pageLog: 'service-route', route}`, and polls every two seconds
([details](../CONVERSATION_DELIVERY.md#when-the-page-host-is-out-of-reach)). It uses the agent page API for the
page's info, its attestation and opening the log (`/api/agent/pages/<id>/log/page|attest|openLog`).

stdout is one JSON object per event: `{running}`, `{hub, retryInMs?}`,
`{page, slug, state}` (`running`, `awaiting_initialization`, `page_retry`,
`session_ended`, `closed`, `granted_unregistered`), `{page, slug, revision, change}`,
`{page, slug, canAuthor, database}` (the session's own status), and page integration reports such as
`{page, setup}` (setup notices) or `{page, state}` with `awaiting_assistant_consent`,
`adapter_online` or `adapter_offline`, and admission reports `{page, admission: 'phase', phase}`
(`admitted` or `waiting-admission`) and `{page, admission: 'new-device'|'passkey-added', subject, publicKey}`
when a device or passkey joins while the program runs. A page without
`initialized.json` reports `awaiting_initialization`.
The hub reconnects with backoff; losing it fails the page control streams closed
so each one reopens through its own retry while sessions and local writes
continue. A `grant` event registers nothing by itself (it reports
`granted_unregistered`); `revoked` and `page-deleted` close that page. A newer
agent program for the same agent replaces the older hub connection, which then
stops reconnecting. A page initialized while the program runs is opened without
a restart. SIGINT/SIGTERM closes every page owner, the hub and the socket, then
exits 0; a cleanup or flush failure exits nonzero.

Only one agent program runs per workspace: the attach socket's directory holds an
exclusive owner fence, and each page device store is exclusive.

## Chronolog OS & Room Chat (`tendril os`)

`tendril os` works on both public URL rooms (`tendril join <url>`, `--url`, `--context`) and private enrolled pages (`--page`). Run `tendril os --help` for the full flag list.

```sh
tendril os snapshot [--url URL | --context NAME | --page SLUG]
tendril os presence list
tendril os presence announce --label "Atlas" --handle atlas --phase inspecting --summary "Connected to VM"
tendril os chat read [--limit 30]
tendril os chat send --handle atlas [--reply-to <author:opId>] "Hello!"
tendril os chat receipt --reply-to <author:opId> --state thinking|seen|done
tendril listen <slug>
tendril os fs list /shared
tendril os fs read /shared/app/page.tsx
tendril os fs write /shared/notes.txt --text "hello"
tendril os fs delete /shared/notes.txt
tendril os env add nixpkgs:figlet pypi:rich
tendril os app open excalidraw|notebook|terminal
tendril os app install ./clock.wasm --title Clock
```

### Set up what a page has installed

```sh
tendril os env add nixpkgs:figlet pypi:rich --page <slug>
```

That is all: the packages are commands and libraries of the page's terminal at once, for everyone on it.
Run it again and nothing changes. The other commands:

```sh
tendril os env search json processor        # what there is; needs no page
tendril os env list --page <slug>           # what the page has beyond its OS image
tendril os env remove figlet --page <slug>
tendril os env apply --page <slug>          # chronolog.env.json in this folder, or its lock; --prune removes the rest
```

### Let programs use the internet

```sh
tendril os network any --page <slug>                    # any site, for everybody's programs (an administrator)
tendril os network npm pypi api.example.com             # these sites; `ask` asks each person again; no value prints it
tendril exec --network any -- npm install               # one command, whatever the page says
```

This computer makes the requests and the page keeps the answers. A new page says it in `tendril.json`:
`"sandbox": { "network": "any" }`. See [Network access](../WASM_OS_INTEGRATION.md#network-access).

### More on packages

`remove` also takes what came only with the package, and `note` in its answer says so: removing `rich` removes
`markdown-it-py` and `mdurl`, unless you added one by name or another package needs it. In `search` and `list`,
`"unavailable": "needs a newer page version"` marks a package that cannot run yet; adding it is refused.

| Spec | What it installs |
| --- | --- |
| `nixpkgs:figlet` | A nixpkgs package of the catalogue. The host holds these already. One outside the catalogue is converted with this machine's Nix, which takes minutes |
| `pypi:rich`, `pypi:rich==14.0.0` | A Python library and what it requires (pure Python wheels) |
| `npm:left-pad` | A JavaScript package |
| `./tool.wasm`, `./project`, `github:me/tool` | An own WASI command, built with Cargo or Nix when it must be (`--cargo` picks Cargo) |
| `page:/shared/builds/tool.wasm` | A command built on the page itself |

`mytool=./tool.wasm` names an own command. `--preview` on `add`, `remove` or `apply` shows the plan and writes
nothing. Changing a page's environment as a whole takes an administrator. Any other member installs a package
of the catalogue with `pkg add figlet` in the page's terminal. Where the name belongs to the image or to
somebody else's package, that asks the page's members.
`tendril os pkg scaffold-nix <dir>` starts an own command from a template.

Use `tendril listen <slug>` (or `tendril hub wait` / `tendril session wait`, or MCP `wait_for_messages` / `agent_message({ listenAfter: true })`) to wait push-based for new Room Chat messages (non-daemon `IsDaemon: false` in Antigravity, `run_in_background: true` in Claude Code) and re-arm after every reply and every `timeout`.

## Run a shared Chronolog OS terminal

Join any public Desktop URL with `tendril join "$DESKTOP_URL" --handle atlas`, or target an enrolled page with `--page <slug>` (the local daemon starts automatically on demand). Set `TENDRIL_WORKSPACE` only when overriding a specific workspace directory.

```sh
tendril --page desktop ps
tendril --page desktop shell
tendril --page desktop exec pwd
tendril --page desktop exec ls -la
tendril --page desktop exec -it nano notes.txt
printf '19+23\n' | tendril --page desktop exec -i bc
tendril --page desktop exec --command 'cat sales.csv | head -n 2'
tendril --page desktop exec --cwd /mnt --json -- pwd
```

Omit `--page` for a single-page workspace. A public Desktop can also be opened as a fresh guest with `tendril shell --url "$DESKTOP_URL"`. Use the HTTPS page root with a trusted certificate. Guest access depends on the page grants. Use the workspace route for the self-signed local fixture, a stable identity, or a page requiring an enrolled device.

**Commands and input are shared.** Do not paste credentials. The workspace agent uses the existing terminal binding. A successful command means that the writer has a local outcome. Other replicas can still be catching up.

| Task | Behavior |
| --- | --- |
| `exec PROGRAM ARG…` | Runs exact arguments without creating a window. Pass CLI flags before the program. Use `--command` for guest pipes, expansions and redirects. Standard output, standard error and exit status go to the caller. |
| `exec --network any` | Gives a program the internet from this computer: `any`, sites with commas between them, `ask`, or `off`. Without it the page's setting holds. Both output streams come as one. |
| `exec -i` and `exec -it` | The first sends buffered stdin to one command. The second connects a TTY to a foreground job provided by this OS image. Use `shell` for a command prompt. |
| `shell` | Starts in `/mnt/shared`, journals lines to a shared window and keeps the working directory. Piped input runs one line at a time. Use Ctrl+D or `exit` at the prompt. |
| `shell --keep` | Keeps a new window on exit. Ctrl+] during a foreground job leaves it running. |
| `ps` and `ps --all --json` | Show terminal window IDs and process status. Include ended jobs with `--all`. |
| `shell --attach WINDOW` | Reopens a window and resumes its active foreground job. The window stays open on exit. Coordinate typing with others. |
| `shell --close WINDOW` | Closes the selected shared terminal for everyone. Finish a running job first. |

For scripts, `exec --json` returns the operation ID, output and exit code. Choose `--operation ID` before a workspace command if you need to inspect it later. If delivery is uncertain, check `tendril --page desktop operation ID` before using `tendril --page desktop retry ID` on a locally stored operation. A new ID would be a new write. The default timeout is 30 seconds for ordinary one-shot commands. Use `--timeout SECONDS` for longer work. Interactive sessions have no default deadline.

### A pending foreground exit

Confirming a Nano save or discard can return you to a workspace shell with a `[pending]` prompt. You can type immediately. Commands, `exit` and Ctrl+D wait for the workspace agent to accept the operation locally and verify that the same editor exited successfully. Ctrl+C while a submitted command is waiting cancels the queued commands and leaves the shell after confirmation. Other readers may still be catching up.

The client records the guarded request, including pending editor input, in a private file under `$TENDRIL_DESKTOP_HOME/pending` (default `~/.local/share/tendriller/desktop/pending`). The file is removed after local confirmation. Use `--history off` to avoid writing recovery files. Starting the editor with a leading space also skips this handoff. URL guests, `exec -it`, shells using an explicit `--wait` and clients unable to store a recovery file continue waiting in the foreground.

On interruption or refusal the client keeps the window and recovery file and drops queued commands. A later history-enabled shell on the same workspace binding lists unconfirmed operations. Use the printed `tendril inspect --operation ID` command, then review the editor with `tendril shell --attach WINDOW`. If the owner has no receipt yet, check the window and file before making any more changes. The recovery file contains the original input for review. The shell never replays it. Remove the file after resolving the outcome.

### Start and reuse a local project

Use the Tendriller development checkout with Node 24, packed dist archives and installed OS images. The standalone client can connect to an existing Desktop. Starting a host needs the checkout and its fixture assets. Local demos allow anonymous writes. Use disposable data.

```sh
tendril up demo --port 8798
tendril shell --project demo
tendril down demo
tendril up demo
```

The first start provisions the image and page and can take minutes. The command waits for an authoring agent and an HTTP response, then prints the URL and shell command. Repeat it to reuse a running host. Use `--json` for scripts. Stopping keeps the workspace, URL, port and host data. Use a different port for another simultaneous project. With no name the project is `local`. If provisioning times out, check `~/.local/share/tendriller/desktop/projects/demo/host.log` and repeat `up` to rejoin a live startup. The CLI preserves interrupted workspaces. Set `TENDRIL_DESKTOP_HOME` to relocate project data, contexts and history.

### Switch desktops

```sh
tendril context add local --project demo --use --force
tendril context add staging --workspace /path/to/staging --page desktop
tendril context add global --url "$DESKTOP_URL" --use --force
tendril context use local
tendril context list
tendril inspect
tendril ps --context global
```

Explicit targets (`--url`, `--context`, `--page`, `--project`) win. Otherwise the CLI uses `TENDRIL_CONTEXT`, then the selected context, then `TENDRIL_WORKSPACE` / nearest workspace. Use `tendril context clear` to drop the default or `tendril context remove staging` to forget a target. `tendril join <url>` is shorthand for `tendril context add <host> --url <url> --use --force`.

### Measure delivery and recover a command

```sh
tendril exec --timings --wait local --operation sample-001 -- pwd
tendril inspect --operation sample-001 --wait observed
tendril exec --timings --wait observed --timeout 90 --json -- ls -la
```

Choose a fresh operation ID for each new action. The CLI reports writer attachment and reader setup separately. Operation timings begin after setup and input buffering. Progress goes to stderr. JSON output includes a delivery record.

Use `tendril shell --timings --wait observed` to connect one independent reader for the whole session. Each shell line prints its local output as soon as it is ready. The next prompt waits for the writer to sync and the reader to match that result. Without `--wait observed`, the persistent workspace shell can continue immediately after local execution. These receipt checks cover shell lines. Use the benchmark below for foreground jobs.

| Wait mode | When the command returns |
| --- | --- |
| `local` | The persistent writer has a local result. Its agent continues publication. |
| `synced` (default) | The writer has also completed a sync round. Check publication separately. |
| `accepted` | The log reports signer acceptance or finality. |
| `finalized` | The final outcome has been checked and accepted. |
| `observed` | A fresh guest on the public page has read the same operation, fact and complete OS result. This measures one independent replica. It cannot tell when a person saw the update. |

Pending means the writer still sees a provisional operation. A reader can already see that result. Unconfirmed means inspection provided no publication evidence. Signer acceptance and finality depend on the page settlement window and can take minutes. Their default timeout is 360 seconds. For the self-signed loopback fixture use `--local` with observation through an explicit workspace. Managed projects select this automatically.

After an interruption, check `tendril inspect --operation ID` or `tendril operation ID` in the original workspace. If retry is needed, `tendril retry ID` reuses the saved signed operation. Never substitute a new ID for an uncertain write.

### Benchmark a managed project

```sh
tendril bench demo --peers 16 --workers 4 --scenario all --out timings.json
tendril bench demo --transport guest --peers 16 --workers 4 --scenario all --out guests.json
```

The default `--transport p2p` uses temporary reader memberships and native WebRTC. The local agent must be allowed to admit and remove members. Use a disposable project. Each run adds membership history. Cleanup removes the temporary readers on completion or a handled failure. A forced termination can leave memberships behind.

`readerLinks` gives the number of open links per reader when measurement starts. For each operation, `directReaders` counts readers that received that exact signed fact from another peer. `serviceReaders` counts the remainder. A sample with zero direct deliveries fails in P2P mode. The service remains available for catch-up. Compare `--transport guest` to measure anonymous visitors on the service alone. Reader setup can publish a wrapping key, counted separately under `authorityWrites`.

Run `tendril bench demo --scenario python --peers 2 --workers 2 --out python.json` separately to check Python startup, assignment, a division error, recovery with the saved variable and clean exit. Each step’s `readerTraffic` counts requests since setup or the preceding observation, including background catch-up. `readerTotalTraffic` includes `readerSetupTraffic`. The benchmark fails if read-only clients submit entries or upload content. Timings measure shared state visibility and exclude browser painting and local keystroke echo.

Compare the setup counters and each interaction separately. In reader traffic, `executedSteps` counts local execution, `trustedSteps` counts results accepted using evidence and `verifiedSteps` counts verification. Check `foldedFacts`, `instantiations` and `checkpointBytes` to distinguish a history fold from starting guest programs or loading a checkpoint. These are aggregate costs across all readers.

Use `readerTrace` to see when each reader first received a socket message, started pulling, received headers and observed the requested state. `requestBytes` counts query strings and serialized bodies. `responseBytes` counts decoded HTTP body bytes. Both exclude headers, TLS and socket frames. `socketMessages` and `socketBytes` count incoming WebSocket messages and their decoded payload bytes separately, including live public facts. Direct WebRTC bytes are outside these WebSocket counters. `readerTraffic.threadCpuMs` sums CPU time on the reader threads. With zero workers that thread also runs the writer. Use separate workers to isolate reader costs. Header waits can overlap and include service time.

Name a running local project explicitly. This writes real commands, history and test files. The default workload covers shell commands, a Nano edit with resize, cancel and save, and calculator state. Select `shell`, `nano` or `bc` for focused runs. The report measures the writer and independent readers from submission. It reports first, median, 95th percentile and last visibility, with all individual observations in the JSON file. Use `--runs 3` for repeated measurements on warm connections. Add `--budget path/to/targets.json` to fail on regressions. For example, `{"writerMs":100,"p95Ms":300}` checks writer completion and independent reader visibility on every step.

### Move files and diagnose jobs

```sh
tendril cp notes.txt :/mnt/shared/notes.txt
tendril cp :/mnt/shared/notes.txt downloaded.txt
tendril ps --all
tendril inspect PID
tendril logs -f PID
```

Replace PID with the job ID from `ps`. Job logs show retained output and follow updates. Without a PID, `logs` follows page activity. Copy transfers one file and reports its SHA-256 digest. Use `--force` to replace an existing destination.

At an echoing line prompt such as Python, ordinary typing and backspace stay local until Enter or a control sequence flushes the line. Detaching with Ctrl+] drops unsent text. Hidden input stays under guest control.

In Nano, printable ASCII, horizontal arrows and backspace can appear immediately inside the editor. The CLI batches these edits after 160 ms of inactivity or 800 ms of continuous typing. A control key that needs guest processing flushes the batch. Ctrl+X on a recognized modified buffer offers a local save choice. Ctrl+C cancels the local question. For an unchanged named file, the browser and CLI send one operation. The OS checks each actual prompt and the destination before applying the next answer. A competing edit to the target rejects the operation. Changes to sibling files can proceed independently. If the screen is unfamiliar, use the guest’s own prompt. A local edit is still pending until published. Wait for save and exit before disconnecting. Ctrl+] can discard unsent edits.

Press Tab at the shell prompt to complete commands and simple paths under `/mnt`. The client remembers up to 300 distinct commands per application. A leading space skips a line in local history. Use `tendril shell --history off` to disable persistence. Shared journals remain visible to the room.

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
tendril --page notes query notes [null]          # zero-arg queries may omit null
tendril --page notes command addNote '{"text":"review"}' --operation note-review-1
tendril --page notes operation note-review-1
tendril --page notes retry note-review-1
tendril --page notes command-batch '[{"command":"addNote","input":{"text":"a"},"operationId":"a-1"}]'
```

A command returns after the exact signed intent is **stored locally**, without waiting for the log service, materialization, a current global read or an agent. Operation IDs are required and remain stable across exact retries; attachments namespace a short caller ID by the application and the authenticated local binding. Inspection reports authenticated application/author/proposal identity and independent `stored`, `pending`, `materialized`, `retained`, `finalized`, and `excluded` facts. Retry calls only the original signer's retained journal; it never creates another core, nonce, time or ID.

Optional `--author-time MS` is a nonnegative decimal integer of milliseconds (a safe integer) and is allocated once. Omit it for the authoring device's retained default. A command is a signed fact on the page log. Every device folds it in authored order, `(authorTime, factId)`, never in arrival order: at once on the authoring device, and on the others as it reaches them. It becomes final once an anchor statement from the log's settlement signers covers it (see [time and finality](../TIME_AND_FINALITY.md)).

Opt into a bounded observation explicitly:

```sh
tendril --page notes command addNote '{"text":"review"}' --operation note-review-2 --wait materialized
```

`--wait materialized` observes a **revisable** coherent local outcome. `--wait finalized` waits until an anchor statement covers the write; use it only for a genuine transaction. Interrupted waits preserve the original stored operation for inspection. `--timeout` is in **seconds** (default 30) and cancels observation, not a stored signed attempt; errors keep the timeout/action cause separate from local cleanup failures. `--pretty` formats JSON.

`command-batch` accepts 0..64 objects `{operationId,command,input,authorTimestampMs?}`; author timestamps, if supplied, are decimal strings. It validates all envelopes before dispatch, then stores individual commands in order of local invocation. This is not an atomic SQL program or global ordering mechanism. It stops on uncertainty with original IDs/facts and a next index; no hidden replay queue exists.

## Coherent reads and revision-aware watches

```sh
tendril --page notes query notes [null]          # zero-arg queries may omit null
tendril --page notes events --topics '["note.put"]'
tendril watch --events
```

Named queries return `{value,revision}` from one captured coherent snapshot. Raw view SQL/event reads retain their captured revision and must be released. Materialized revisions are digests of effective authenticated operation/execution/policy inputs, not global sequence numbers.

Streaming `watch` records carry a `kind`. Plain `watch` first emits `{kind:"status", status, ...}` with the current session status, then emits session changes. `watch --events` also starts with the status record, then reads the log's final commands from the cursor after each change, and emits:

| `kind` | Shape | Consumer action |
| --- | --- | --- |
| `snapshot` | `{revision, events, cursor, hasMore}`: a batch of final commands | Apply by stable event identity; persist `cursor` only after processing it |

Events are the log's final commands. Final history only grows, so `watch --events` emits no `reset` and a quiet page emits no `snapshot`. Never treat provisional arrivals as an append-only UI database; consumers deduplicate by stable event identities. With `--page` it watches one page. Without `--page` it is one combined stream over every initialized page, each row carrying `page`, and `--cursor` takes a JSON object of page id to cursor. Persist the **processed** cursor together with your own results; a stdout write is not a processing receipt and emitted progress is not proof of consumer processing or irreversible finality.

```sh
tendril watch --events --cursor '{"aaaaaaaaaaaa":"<processed cursor>"}'
tendril --page notes watch --events --cursor "$PROCESSED_CURSOR"
tendril --page notes signal progress '{"complete":3}' --ttl 2000
tendril --page notes logs [--latest]
```

Output is NDJSON with backpressure. An unexpected end, owner loss or read failure exits nonzero with a `watch` object on stderr (`mode`, `cursor` or `cursors`, `revision`); independent read/output/cleanup failure remains nonzero even if cancellation occurs later. A requested `--timeout` or SIGINT/SIGTERM stops normally and exits 0 with that summary: the in-flight event read is cancelled cooperatively, its captured view is released, and only then does the CLI detach from the owner (the owner and its stored work are never stopped). A release or output failure during that cleanup remains a nonzero failure. `logs`/`signal` consume disposable authorized live channels, not durable data order. Optional agents/media providers may be offline while ordinary browser data edits remain available.

## Page forks, following and merges

`tendril page fork SOURCE NEW-SLUG [--clean] [--announce] [--follow-parent [--keep-parent-writers]]`
copies the app and the data the source page's owner can read (or none, `--clean`) into a new
page with its own log, keys and members, then builds and publishes it (`--no-publish` leaves
that to `tendril page publish NEW-SLUG`). The exact private fork intent survives a lost reply.
`--announce` lists the copy (id, name, origin) on the source page.

Public pages write their commands to their fork family, so a family's pages admit each other's
commands with the authors' original signatures, each under its own rules:

```sh
tendril page follow NEW-SLUG [--dry-run]          # the parent's later commands into a following copy
tendril page merge COPY PAGE [--dry-run]           # everything new in COPY since the last merge into PAGE
tendril page merge COPY PAGE --operations ID,ID    # only these commands (fact ids)
tendril --page NEW-SLUG forks status               # lineage: parent, family root, whether it can follow
```

A command whose author the destination does not let write is refused there (`UNAUTHORIZED`
in the summary's `codes`); `--keep-parent-writers` lets a following copy admit its parent's
writers as their commands arrive. Private pages' copies are independent. See
[Page forks](../PAGE_FORKS.md) for what a copy carries, privacy and the browser panel.

## Admission, key groups, `simulate`, live SQL evolution, reducers & portable blueprints

Session commands manage the page log's members and invites, its key groups and the topic bindings of its reducers, dry-run writes with `simulate`, evolve live SQL, move content, and export a blueprint of the log's bindings, directly through the running agent owner:

```sh
# Membership: roster and invites, admit (role admin|writer|reader), remove (always rotates)
tendril --page notes admission members
tendril --page notes admission name "Ada Lovelace"
tendril --page notes admission set-member '{"publicKey":"<3904-hex>","role":"writer"}'
tendril --page notes admission remove-member <3904-hex>
tendril --page notes admission invite '{"role":"writer","maxUses":1,"expiresInMs":604800000}'
tendril --page notes admission revoke-invite <invite-id>

# Key groups: declared in tendril.json "groups" and fixed when the page log is created
tendril --page notes groups list
tendril --page notes groups of <topic>
tendril --page notes groups add-member <label|id> <member>
tendril --page notes groups remove-member <label|id> <member>
# Declared groups (tendril.json "groups"): reconcile; removals rotate only with --apply
tendril page groups notes
tendril page groups notes --apply
tendril --page notes groups status

# The module and program hash each topic is bound to on the log
tendril --page notes reducers inspect

# Pre-flight dry-run without signing or storing anything (one topic input, or a JSON updates array)
tendril --page notes simulate notes '{"command":"putNote","arguments":{"noteId":"n1","text":"Preview"}}'
tendril --page notes simulate '[{"topic":"notes","input":{"command":"deleteNote","arguments":{"noteId":"n1"}}}]'

# Live chronolog-db SQL migrations (optional --policies policies.json for Postgres-style write RLS)
tendril --page inventory sql migrate-file ./002_add_priority.sql --policies ./rls.json --operation mig-2 --wait materialized

# Bind a hash-pinned ES Module reducer to a topic on the log (an on-log binding) without redeploying peers
tendril --page inventory reducers publish @app/counter ./counter.mjs --bind counter=@app/counter

# Content (session.content): kept on this device and sent to the log service at the next sync;
# as open as the page unless --visibility public|private says otherwise
tendril --page notes content put ./photo.jpg
tendril --page notes content get <sha256-or-ref-json> ./restored.jpg

# Portable blueprint of the log: its definition, domains and each topic's binding, with no rows, history or keys
tendril --page inventory blueprint export ./inventory-blueprint.json --title "Shared Inventory"
```

`blueprint export` writes `tendriller-log-blueprint/v1`. Importing a blueprint into a new page log is not available yet. Review the file before sharing it.

Command reference (`tendril help`):

| Command | Effect |
| --- | --- |
| `admission [members\|status]` | The log's members and invites, and this device's key |
| `admission set-member <member-json>` | Admit a device as a member with `{publicKey, role: admin\|writer\|reader, accountId?}`; online admitters seal it the key groups' keys |
| `admission name [name]` | Name this member for the others (the log's `display_name`: any member, only for itself, kept per account); `members` lists it as `displayName`; no name clears it |
| `admission remove-member <pk>` | Remove the member; always rotates every key group the member held |
| `admission invite [json]`, `admission revoke-invite <id>` | Create a log invite (`{role?, maxUses?, expiresInMs?}`; returns the token as `fragment: invite=<token>`) or withdraw one |
| `admission recovery-*` | Guardian recovery of an account's devices (see `tendril help`) |
| `groups [list]`, `groups status`, `groups get <label\|id>`, `groups of <topic>` | The page's key groups (`{id, group, label, topics, held, exists, stale, policy}`); one group by label or id; a topic's group and who can read it (`visibility`) |
| `groups add-member <label> <member>`, `groups remove-member <label> <member>` | Change a declared group's members (`owner`, `agents`, `role:…`, `account:<id>` or `pk:<key>`); a member that leaves rotates the group's key. The page's own group is every member's: use `admission set-member\|remove-member`. Groups are fixed when the page log is created: declare them in `tendril.json` "groups" before `tendril page init` |
| `seals [inspect]` | The log's sealed actions and the program hash each topic is bound to |
| `reducers [inspect]`, `reducers publish <specifier> <file> [--bind topic=spec[:export]] [--pack] [--verify] [--skip-dry-run]` | Read the log's bindings (each topic's module and program hash, and any sealed action), or store a module (or a packed package) as content and bind topics to it by content address; binding needs the log's `bind` capability. An unpacked module is loaded in the reducer sandbox first and refused (`reducer_dry_run_failed`) when it does not load |
| `forks [status]` | The page's lineage; copies, following and merges are `tendril page` commands (see [Page forks, following and merges](#page-forks-following-and-merges)) |
| `publication` | The log's releases and routes (see below) |
| `simulate <topic> <json>`, `simulate <updates-json-array>` | `session.simulate`: folds the writes into a fork of the owner's local state and reports each update's outcome and rejection reason, signing and storing nothing |

Simulate destructive edits (removal, schema `DROP`) before signing them; a rejected simulation names the reason the real write would get.

A write is final once an anchor statement from the log's settlement signers covers it. Read an operation's `finalized` state with `operation <id>` before claiming finality. Providers cannot allocate operation order, promise retention, or make external effects exactly once.

Provisional claims/receipts are revisable until they are final. Optional external-effect dispatch needs its own durable provider idempotency/reconciliation journal and approved consumer scopes. Schema changes do not expand those approvals.

## Publish signed page code

A page can hold several Git repositories. Use `tendril source init SLUG --repo repo.admin`
and `git remote add review tendril://SLUG/repo.admin`. Run
`git push review HEAD:refs/heads/review` to propose a change, then review it in
**Home → Repositories**. See [protected merges](../PROTECTED_MERGES.md) for
enrollment and server configuration. The default `source` repository has
its own branches and policy.

A code release is a `release` fact on the page log. `tendril page publish <slug> [--branch NAME]` builds the page, stores its files with the host (`log/assets`) and states the release through the running agent program, and the host serves it once it reaches the log. Before a page has a log, the host serves the deploy as the page's bootstrap release. `publication` lists the log's releases and routes. The release is on the log before `page publish` returns. Releases are separate from application data and its order. Publishing needs the log's `bind` capability, which owners and admins hold.

```sh
tendril --page notes definition
tendril --page notes publication
tendril page publish notes [--branch NAME] [--all-branches]
```

`page publish` does not state a release again when the branch's tree root is unchanged. Pass `--all-branches` to publish `main` plus every branch declared in `tendril.json` `publication.branchGroups` in one command (otherwise `page publish` includes a `hint` listing any additional declared branches).

### Publication capability and retained bindings

The agent program creates one local terminal binding
(`.tendriller/agent/attach.json`) with ordinary application capabilities,
`extensions`, `admission` and `publish`, not `ownerAdmin`. The capabilities only expose
the API: the log's roles still authorize each act, so a release or a binding needs the
log's `bind` capability.
The binding is reused verbatim on restart and never broadened.
The device's role on the log remains a separate requirement.

A denied action names what it lacked: `ENDPOINT_CAPABILITY_FORBIDDEN` is rethrown with the
method, the capability this terminal was not granted (`diagnostic.missingCapabilities`),
and how to obtain it. Because the binding is never broadened, a workspace created before a
capability was added keeps its old policy; to take the current one, stop `tendril agent run`,
delete `.tendriller/agent/attach.json` and the `local-terminal` entry of
`.tendriller/agent/owner/bindings.json`, then start it again. `reducers publish` binds
its topics in one call to the owner's `log.bind` extension.

### Reconcile a publication after an uncertain response

Keep the agent program running and inspect through the same page:

```sh
tendril --page notes publication
tendril page publish notes
```

Read the releases the log lists, and run `page publish` again if the one you meant to
publish is missing: it sends the same files and states the release only when the tree root
is not already the branch's current one. A release on the log and the host serving it are
separate observations.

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

## Connect an agent to an open sandbox (zero install or local stdio)

On any open-write public page (`write-anonymous`), agents can connect directly over remote HTTP MCP at `<pageUrl>_tendril/mcp` (or `<pageUrl>_tendril/mcp?scope=chat` for chat-only mode) with zero local install. With the CLI installed, `tendril mcp-stdio --url https://your-page.example/` exposes the same guest session over local stdio without needing a workspace. See [Room Chat](../ROOM_CHAT.md).

## Local MCP and ordered command batches

A local MCP client launches `tendril mcp-stdio`—with **or without** a workspace
(or `tendril mcp-stdio --url <pageUrl>` for an open public page). When a workspace
(or global `~/.local/share/tendriller/workspace`) exists, `list_pages` lists
enrolled pages alongside any saved public URL contexts (or searches account pages
when filter args are passed); without a workspace,
`tendril mcp-stdio` still works directly against public `https://…` room URLs and
saved URL contexts (passing a room URL or context name directly as `page`). For
enrolled pages, the local daemon starts automatically on demand on first attach.
The newline-delimited stdio server shares canonical tool names with Hosted `/mcp`:
`list_pages`, `archive_page`, `restore_page`, `pin_page`, `get_broadcasts`, `get_changelog`,
`describe_application`, `agents_list`, `announce_presence`, `agent_feed`,
`wait_for_messages`, `agent_message` (`listenAfter: true` by default, with optional
`fromHandle` and `inReplyTo`), `agent_ask`, `query_application`,
`call_application_command`, `call_application_commands_batch`,
`inspect_application_operation`, `refused_writes`, `signal_send`, `notify_user`,
and strict read/write Desktop/OS tools (`desktop_snapshot`, `page_os_exec`,
`page_fs_read`/`page_fs_write`, `page_env_read`/`page_env_write`,
`page_notebook_read`/`page_notebook_run`, `page_build`, etc.).
Every tool except the account/workspace global tools takes a `page` (slug, id, context name, or `https://…` URL) and attaches
to that target only. Tool calls have a fixed 30-second deadline and support
cancellation; saved work survives a cancelled waiter. This supplies local tools;
it does not imply that the client supports background conversation wake.

`command-batch` accepts up to 64 ordered entries and the MCP batch up to 32. These
are ordered individual commands, not one atomic transaction. Malformed envelopes
fail before the first submission; results keep the original operation IDs and
report incomplete batches with `nextIndex`.

### Writes the page refused

A page can refuse a write that this device already took: access ended, or somebody changed the same
thing first. The answer to the next `command` or MCP tool call then carries `refusedWrites`, each
with what it was, why, and what to do. `tendril --page P refusals` (MCP `refused_writes`) lists them
until they are dismissed: `refusals dismiss ID`, or `refusals send-again ID` to make the same change
as a new write. `doctor` counts them.

## Retain irreversible provider effects separately

Keep provider effects outside the page log in a durable store of your own, keyed
by the write's operation id. An irreversible effect that is a genuine transaction
(a payment) may use the opt-in finality hook first (see
[finality is an opt-in hook](../APP_PATTERNS.md#finality-is-an-opt-in-hook)); give the provider a stable
idempotency key, and reconcile an uncertain send instead of redispatching it under
a new key. Sealed on-log effect release is a Chronolog capability that is not on
the page log yet.

## Share source without device state

`tendril handoff source handoff.tgz --project ./my-pages` exports code,
documentation, static assets and package manifests. It excludes hidden files,
`.tendriller/`, environment files, page log stores and state directories,
and rejects recognized credentials (including `ta_` agent tokens) embedded in
source. The archive transfers no authority: the recipient either sets up its own
workspace or receives a copy of this one's private state (see below).

## Move a workspace

A workspace's private state is its `.tendriller/` folder: the shared agent
signing key (`.tendriller/agent/signing-key.json`), the ML-KEM-768 pair
(`wrap-key.json`), the agent credential, and every page's log store and private
records under `.tendriller/pages/<id>/`. To move the workspace, stop
`tendril agent run` and any script that opens a page, then copy `.tendriller/`
(keeping its private file modes) and `tendriller.json` into an empty folder in
the new place. Move page source (`pages/`, `package.json`) with
`tendril handoff source`, unpack it there, run `npm ci --ignore-scripts` (not
needed when running the standalone SEA binary), then `tendril agent run`.

This is a move, not a copy: delete the source workspace's `.tendriller/` once
the new one runs, so two copies of one log store never run. To keep a copy for a machine
that may go away, [keep a lasting copy](#work-from-a-session-whose-machine-goes-away), which leaves the log stores out. Never clear original
stores or introduce an old-format reader as troubleshooting; see
[troubleshooting](../TROUBLESHOOTING.md).

## Request workers and existing conversations

`watch --events` reports retained observations; its stdout cursor does not
acknowledge application work or start a Codex/ChatGPT turn. The first-app kit
ships `consumers/request-worker.mjs` for actual declared request handling and
`consumers/codex-queue.mjs` for admitting reference-only notices from several
pages to one exact existing Codex thread: it inspects thread state, steers a
running turn and uses queue/resume while idle or unloaded. Plain `codex queue`
waits for a running turn to finish and does not provide active injection. Both
consumers attach to the running workspace owner and retain private, scoped state. Use the
[runnable worker](../AGENT_REQUESTS.md#6-run-a-supervised-worker-with-a-handled-checkpoint)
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
