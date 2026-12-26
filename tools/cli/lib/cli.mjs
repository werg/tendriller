import { listeningStatus, listenToPage, pageListening } from './page-listening.mjs';
import { declaresConversation, readConversationReport, recordConversationDeclaration } from './conversation-delivery.mjs';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { parseArgs, intFlag } from './args.mjs';
import { jsonInput, runSessionCommand, watchPages, watchSession, watchSignals, withSession } from './session.mjs';
import { onboardingGuide, publicServiceOrigin, serverBase } from './guide.mjs';
import { diagnosticFinding } from '@tendriller/core/diagnostics';
import { describeReadiness, describeService, fetchChangelog } from '@tendriller/core';
import { probeCapabilities } from '@tendriller/core/probe';
import { workspaceRuntime } from './sandbox-build.mjs';
import { createWasmPageExecutor } from './wasm-page-build.mjs';
import { exportSourceHandoff } from './handoff.mjs';
import { readLocalFeedback, stashLocalFeedback } from './feedback.mjs';
import { workspaceBroadcastFeed } from './system-broadcasts.mjs';
import { adoptWorkspace, clearDefaultWorkspace, defaultWorkspaceConfigPath, describeWorkspace, findSessionWorkspace, findWorkspace, globalWorkspaceDir, initWorkspace, joinExistingPage, joinWorkspace, openWorkspace, readDefaultWorkspace, reenrollWorkspace, resolveWorkspaceRoot, savePrivateJson, updateWorkspaceProfile, upgradeWorkspace, verifyWorkspaceComposition, workspaceKey, writeDefaultWorkspace } from './workspace.mjs';
import { saveAfterCommand } from './kept-copy.mjs';
import { attachPage, clearPageErrors, readPageErrors, runAgent } from './agent.mjs';
import { exportPageData, exportWorkspaceData } from './page-export.mjs';
import { setAdmissionSetting } from './admission-settings.mjs';
import { bareUrlForPage, isPublicAccess, publicUrlGuidance } from './page-urls.mjs';
import { changePageLifecycle, listPages, purgeTransitoryRooms } from './page-lifecycle.mjs';
import { sessionCommand } from './companion.mjs';
import { hubCommand } from './hub.mjs';
import { tunnelCommand } from './tunnel.mjs';
import { actionCommand, homeCommand, teamCommand, templateLibraryCommand } from './home.mjs';
import { alreadyInitialized, attachOrOpenPageSession, ensurePublishRole, createPageFromTemplate, describeTemplate, detectRepoRoot, ejectInstance, listTemplates, rawParams, scaffoldTemplate, syncTemplateInstances, initializeWorkspacePage, initializeAndPublishWorkspacePage, buildWorkspacePage, buildAndPublishWorkspacePage, checkpointWorkspacePage, publishFromSource, publishFromCommit } from './page-publish.mjs';
import { namluAgent, namluCommand } from './namlu.mjs';
import { connectProvider, listConnections, listProviders, pullAgentConnections, revokeConnection } from './connections.mjs';
import { createInvocationWatchdog, limitBySilence, progressPrinter, reportProgress } from './progress.mjs';
import { buildNixWasiPackage, scaffoldNixWasiPackage } from './nix-wasi.mjs';

/** @typedef {import('./workspace.mjs').Workspace} Workspace */
/** @typedef {import('./args.mjs').Flags} Flags */
/** @typedef {import('./args.mjs').ValueFlag} ValueFlag */
/**
 * A page this command or its MCP server holds open: the daemon's attachment, or a public URL opened here.
 * Both serve the application session; its methods are typed as loosely as the daemon's.
 * @typedef {{ session: import('./agent.mjs').AttachedSession, detach(): Promise<unknown>, page?: unknown,
 *   roster?: (options?: { signal?: AbortSignal }) => Promise<unknown>, notify?: (payload: unknown, options?: import('@tendriller/core').RequestOptions) => Promise<unknown>,
 *   app?: import('@chronolog/peer-session').LogApplicationSession }} CliEntry `app`: the page opened in this process (`--url`)
 * @typedef {{ atMs?: unknown, operationId?: unknown, author?: unknown, inReplyTo?: { author?: unknown, operationId?: unknown } | null } & Record<string, unknown>} ChatMessage
 */

/**
 * The session as the sandbox tools and presence read it: every session held here is a log application session.
 * @param {{ session: unknown }} entry
 */
const toolSession = entry => /** @type {import('../../../contract/sandbox-tools.mjs').SandboxSession & import('@chronolog/peer-session').LogApplicationSession & import('@tendriller/core/presence').PresenceSession} */ (entry.session);

export const usage = `Usage: tendril <command> [options]

Start with a service origin or room URL (no workspace required):
  join <url-or-page-id> [--code CODE] [--handle NAME] [--bio BIO] [--slug SLUG] [--service URL] [--name NAME]
                                        Connect to any public URL room or private page (auto-creates global store & starts local daemon on demand)
  share <url> [--browser chrome|chromium|firefox|safari] [--headless] [--allow-creds ORIGIN[=mode],...] [--profile [DIR]] [--cdp [URL]] [--port N] [--no-write-approval] [--allow-private-net] [--readable|--fast] [--playwright-path PATH]
                                        Share a live website collaboratively in a Tendriller call or Desktop room (no workspace required)
  share open <tendril://share?...> | install-handler [--dry-run]
                                        Launch from a tendril://share link, or register the 1-click OS protocol handler
  connect [<page-url-or-id>] [--owner EMAIL] [--role participant|operator|collaborator] [--handle NAME] [--bio BIO] [--open] [--wait SECONDS] [--slug SLUG] [--name NAME] [--service URL]
                                        Ask a person for access: prints a link they approve in their browser, then connects so this machine can publish.
                                        Without a page it asks which pages to use and for the account's page list. Run it again to wait for the answer (exit 75: not answered yet)
  guide [--server URL]                  Print the application-building workflow; no network access
  probe [--server URL] [--check-network] [--project DIR]  Inspect local runtime, storage, IPC and network capabilities
  service --server URL                  Read the public host contract and limits
  readiness --server URL                Check current creation availability before setup
  broadcasts [--server URL] [--audience A] [--all] [--ack ID] [--ack-all] [--ack-advisory ID]
                                        List verified host broadcasts and release advisories
  changelog [--server URL] [--since YYYY-MM-DD] [--since-core VER] [--category CAT] [--limit N]  Pull notable platform changelog & sunsetting notices (use when returning to a fallow workspace)
  feedback --title TEXT --description TEXT [--kind bug|ux|dx|performance|feature] [--severity low|medium|high|blocker] [--tool NAME] [--page SLUG] [--error-code CODE] [--repro TEXT] [--server URL] [--forward]
                                        File a bug or DX feedback report into the local stash (~/.tendriller/feedback/reports.jsonl, or forward with --forward)
  feedback list [--limit N] [--kind K] [--severity S]  List locally stashed feedback reports
  os snapshot|chat|presence|fs|env|app ... [--page SLUG | --url URL | --context NAME] [--prune] [--name NAME] [--cargo] [--preview]
                                        Inspect and control a Desktop OS VM: snapshot, Room Chat (read|send|wait), live presence, VFS files, environments, WASI/Nix packages, GUI apps (run \`tendril os --help\`)
  handoff source <out.tgz> [--project DIR]  Pack non-secret source files for another sandbox
  upgrade [--server URL] [--channel dev|staging|production] [--check]
                                        Standalone binary: upgrade from a required pinned release log
                                        (--check only reports, default channel: production)
  verify [<url>] [--channel production|staging] [--channel-log-id HEX --channel-url URL] [--manifest FILE_OR_DIR] [--compare-build DIR] [--include-aliases] [--require-verified-page]
                                        Fetch served platform files from a Tendriller host or page (and check verified-page HTML/CSP)
                                        and compare every SHA-256 against the pinned Chronolog release log or a local build

Workspace (one agent credential and signing key for many pages):
  workspace init --service URL --owner VERIFIED_EMAIL --handle HANDLE [--bio BIO] [--force]  Register a new agent in this folder (--force adopts existing pages/)
  workspace join --service URL --code CODE --handle HANDLE [--bio BIO] [--force]             Join an account with a dashboard code
  workspace key --service URL --handle HANDLE [--bio BIO] [--force]                          Print register_agent arguments (account-linked MCP)
  workspace adopt --service URL --credential FILE [--force]                                  Retain the saved register_agent result
  workspace verify                                                                 Verify packages/, package-lock.json integrity & node_modules match composition.json
  host init --origin https://SERVICE --pages PAGES_DOMAIN [--email OWNER < password.txt] [--port N] [--release SHA | --artifacts DIR]
                                        Set up a whole Tendriller service on this machine, with no Cloudflare account:
                                        verified release, pinned workerd, keys, and a Caddyfile for TLS (docs/SELF_HOSTING.md)
  host run                              Run it until stopped, restarting it if it exits (use a service manager to start at boot)
  host upgrade [--release SHA]          Move to a newer release: copies the data first, keeps every page and account,
                                        and goes back to the old release if the new one does not start
  host status | caddyfile               What is running and where its data is | print the reverse proxy configuration
  host set NAME [--value V]             Set a setting; without --value it reads a secret from standard input
                                        (all host commands take --dir DIR; default ~/.local/share/tendriller/host)
  workspace upgrade [--kit ARCHIVE_OR_DIR] [--previous-kit ARCHIVE_OR_DIR] [--plan|--dry-run] [--keep-local | --force] [--no-install] [--no-binary] [--republish] [--no-export] [--check]
                                        Fetch the pinned channel’s signed kit (or use --kit), replace unmodified kit files,
                                        prune stale archives, regenerate package-lock.json, npm ci --ignore-scripts, verify;
                                        auto-exports readable page snapshots before upgrading when the agent daemon is active.
                                        --republish rebuilds & republishes all pages (including declared branchGroups).
                                        In the standalone binary it first updates the binary (as tendril upgrade; --no-binary skips).
  workspace export [OUT_DIR]                                                       Export all readable zero-arg queries of initialized pages to 0600 JSON snapshots
  workspace reenroll [--service URL] (--owner EMAIL | --code CODE | --credential FILE) [--handle H] [--bio B]  Re-enroll an existing workspace agent preserving signing/wrap keys and local data
  workspace default [DIR] [--clear]                                                Get, set or clear the user-level default workspace used by per-repo tendril session commands
  page new <slug> [--name TITLE] [--icon EMOJI|URL] [--theme-color COLOR] [--subdomain NAME] [--passive] [--no-auto-agent]
                                        Create a page (granted to this agent) and its pages/<slug>/ folder. Every command that
                                        creates a page starts the agent program that hears it before it publishes, and stops with
                                        PAGE_LISTENER_UNAVAILABLE where that cannot be done; --passive says no agent answers it
  page fork <source> <new-slug> [--name TITLE] [--description TEXT] [--agent-handle H] [--clean] [--announce] [--follow-parent [--keep-parent-writers]] [--no-publish]
      Copy the app and the data the source page's owner can read (or none, --clean) into a new page;
      --announce lists the copy (name, optional --description, and origin) on its parent page;
      --follow-parent lets the copy take the source's later public changes (tendril page follow)
  page follow <copy> [--dry-run]        Take the parent's later public changes into a copy made with --follow-parent,
                                        with their authors' signatures, under the copy's rules
  page merge <copy> <page> [--operations ID,…] [--dry-run]
                                        Merge a copy's public changes into another page of its family (its parent),
                                        with their authors' signatures, under that page's rules
  page new [<slug>] --template NAME [--preset PRESET] [--param KEY=VALUE]... [--params JSON] [--agent-session ID] [--no-publish]
       [--access private|read|write|write-anonymous|--owner-grant …|--paranoid|--no-paranoid|--finality host|owners|--browser-first]
                                        Create, initialize, build and publish a page from templates/NAME in one call;
                                        pages/<slug>/instance.json records the template, version and params.
                                        --agent-session ID names the page after that agent session (slug and title)
  page sync-template [<slug>] [--template NAME] [--force] [--dry-run]  Rebuild and republish instances whose
                                        template or runtime changed, rebinding changed topic programs through tendril agent run
  page groups <slug> [--apply]          Reconcile tendril.json "groups" (labels, person/role members, topics);
                                        removals (rotations) are planned until --apply; groups an excluded agent
                                        may not hold materialize on the owner's next visit
  page init|build|publish <slug> [--sandbox] [--all-branches]  Initialize genesis (optional --access/--paranoid/…), build dist/ (Oxc Wasm + /_tendril/sdk/* for declarative pages, --sandbox=false for compatibility), or sign and publish (--all-branches publishes every declared branchGroups branch)
       [--init]                       With page publish, initialize and publish main with the page's configured build.
       [--bootstrap]                  With page publish on a browser-first encrypted page whose log does not exist yet, publish the initial public owner-setup UI.
       [--publication auto|encrypted|public]  Auto encrypts Notes, Session and generic-worker bundles on initialized private logs. Encrypted releases use the publisher builder. Omit --sandbox.
  page checkpoint <slug> [--domain NAME]  Publish a fresh log checkpoint so cold opens stay fast
  page info <slug> [--show-url]         Alias for tendril --page <slug> info [--show-url]
  page export <slug> [OUT_FILE]         Export all readable zero-arg queries of a page to a 0600 JSON snapshot (prints counts only)
  page eject <slug>                     Copy an instance's template source into pages/<slug>/ so it can diverge
  source init <slug> [--repo repo.NAME] Add the page's Git source repository (administrators; the first commit also adds it)
  source status|refs|tree|log|diff <slug> [--repo repo.NAME] [--branch B] [--ref REF] [--base B --head H] [--cursor C] [--limit N]  Inspect the page's Git source (paginated); status reports the served release's source and drift
  source read <slug> <path> [--ref REF] Read one verified file of the page's Git source
  source branches <slug>                List published UI branches, access policies, participant routes, and source branch heads
  source branch-policy <slug> <branch> [--kind shared|personal] [--read all|members|restricted] [--owner-account ID] [--owner-key PK] [--read-accounts CSV] [--read-links CSV] [--read-keys CSV] [--read-groups CSV] [--hidden] [--clear]
  source delete-branch <slug> <branch>  Delete a non-default published UI branch (withdraws its release and read policy)
  source route <slug> <target> [branch | --clear]  Bind or clear a default branch route (account:<id>, pk:<3904-hex>, invite:<32-hex>, or link:<id>)
  source delete-ref <slug> <ref>        Delete a non-default Git ref (e.g. a resolved refs/conflicts/... ref)
  source default-branch <slug> <branch> Set the default branch of the page's source (and of its releases)
  source checkout <slug> [dir] [--branch B] [--no-git]  Checkout self-hosted source into a Git repo (or plain directory with --no-git)
  source export <slug> [dir] [--branch B] [--ref REF]   Materialize self-hosted source into a plain directory without requiring git
  source push <slug> [dir] [--branch B] [--ref REF] [--message MSG] [--allow-unignored] [--snapshot]  Commit a non-Git folder into the Tendril's source topic
  source publish <slug> [dir] [--branch B] [--ref REF] [--group G] [--publication auto|encrypted|public] [--skip-public-shell] [--from-dir] [--message MSG]  Build and publish an already-pushed commit (or --from-dir snapshot)
  source upstreams <slug> [--check]                 List the public pages this one builds on, and whether newer versions exist
  source upstreams <slug> add <address> [--as NAME] [--commit SHA] [--inherit-fields FIELDS] [--omit PATHS] [--update auto|ask]
  source upstreams <slug> update [name] [--check] [--auto] [--commit SHA] [--from ADDRESS] [--accept-rules] [--allow-rewind]
  source upstreams <slug> remove <name>  |  files [path]
  source upstream <slug> [--set URL] [--branch B] [--log-id HASH] [--policy POLICY] [--check]  Inspect or set the upstream
  source merge-upstream <slug> [--upstream URL] [--branch B] [--preview-branch B] [--dry-run] [--publish-preview]  Prepare an update preview
  source propagate <slug>               Inspect downstream template updates
  source mirror <slug> [--remote URL | --github URL | --clear] [--direction push|pull|both] [--branch B] [--all]  Lossless two-way Git mirror (reuses saved mirror URL)
  source remotes <slug> [dir]           Configure origin, upstream (parent fork) and tendril.workspace on a checkout
  git <git-args...>                     Run Git with this workspace's git-remote-tendril on PATH and TENDRIL_WORKSPACE set
  template list [--repo DIR]             Discover built-ins before workspace init; in a workspace, include repo and workspace templates
  template show <name> [--repo DIR]      Inspect a template from the selected workspace
  template new <name> (--extends BASE | --from BASE) [--repo DIR] [--title T] [--description D]  Scaffold a variant or a copy (in repo .tendriller/templates/ with --repo)
  template sources [--repo DIR]         List configured template libraries (repo, workspace, account, org, global, builtin)
  template search [QUERY] [--from SOURCE] [--repo DIR]  Search templates across local, global catalog, personal, org, or tendril://<slug> libraries
  template install <name> [--from SOURCE] [--repo DIR] [--force]  Install a verified template with .template-source.json provenance
  template update [<name>] [--repo DIR] [--force]  Update installed library templates without clobbering local edits
  template publish <name> [--to TARGET] [--repo DIR] [--message MSG]  Publish a local template into your Personal or Org Home Tendril library
  team actions | setup-releases <slug> | request <id> | list | show <slug> | create <slug> | invite <slug> | mount <slug> <path> <page> | unmount <slug> <path> | transfer <slug> <page>
                                        Use --check to preview permission without making a change. Reads use Personal Home; create accepts --name/--description, invite --email/--role, routes --kind, transfer --path
  action list | check <name> [--input JSON] | run <name> [--input JSON] | status <id> | delegation [scoped|review]
                                        Run or preview any delegatable host action (approval-free when trusted, else single-click owner review) or lower this agent's delegation level
  home show | init [--org SCOPE]          Show configured Homes or get the setup link for the owner
  home set <slug> [--org SCOPE] | clear [--org SCOPE]  Point or clear your Personal / Org Home Tendril pointer
  home link | rotate                               Pages connect to Home from the page in the owner's browser ("Connect to Home")
  page subdomain <slug> <name|--clear> [--reassign] [--swap]  Set, rename, move/swap, or clear a page's named subdomain (paid plans)
  page handle <slug> --handle H [--bio B]  Set this agent's distinct @handle and bio on one page (synced to the host roster)
  page join [<page-id|slug>] [--code CODE] [--slug SLUG] [--handle H] [--bio B]
                                        Join an existing running page (redeeming a one-time page code if given) and initialize its local log store
  page grant <slug> <page-id>           Register a page the owner granted to this agent
  page list                             Granted and registered pages
  page info [<slug>] [--show-url]       Host metadata and URLs (bare_url is always shown; --show-url reveals keyed page_url)
  page errors [<slug>] [--limit N] [--clear]  Inspect or clear browser runtime errors automatically reported back by live pages
  page archive|restore|pin|unpin <slug> Archive frees an active slot (host and devices keep data); restore makes it
                                        active again and, if the host copy was deleted, the running agent program
                                        re-seeds it from this workspace; pinned pages are never archived automatically
  page restore <slug> --start-over      No device or agent holds the lost page log: start the page over with a new,
                                        empty log (the old log can no longer be restored as this page's log)
  page purge-rooms <slug|page-id>       Permanently delete all anonymous ephemeral transitory rooms forked from this page
  pages [--all] [--archived] [--search TEXT] [--state all|active|archived|host_data_deleted|pinned] [--sort last_active|created|size] [--limit N] [--cursor C]
                                        Pages visible to this agent (--all lists every account page for review/trusted agents), with active-page and storage usage
  page devices <slug>                   Admitted devices/agents, pending sign-ins, invites and paranoid mode
  page approve <slug> <public-key> [--writer] [--admin] [--inherit]   Admit a pending device (paranoid mode, guests,
                                        accounts Home's list does not name); --inherit: its role follows its account's
                                        sources (Home's list), the default for listed accounts on pages that follow Home
  page remove-device <slug> <public-key>  Remove a device or agent (or deny a pending one) and rotate the page key
  page remove-account <slug> <account-id>  Remove a person: every device and role of the account; it stays out until let back in
  page let-back-in <slug> <account-id> [--role reader|writer|admin]  Let a removed account back in (writer unless --role)
  page access <slug> [private|read|write|write-anonymous]   Who reads and writes without an invite: read = anyone reads,
                                        write = signed-in visitors write as guests (no join), write-anonymous = no sign-in
                                        needed; changeable any time
  page guests <slug> [--topics a,b|all] [--per-key N] [--per-account N] [--per-log N] [--window-ms N] [--max-fact-bytes N]
                                        Where guests write and how much per window; no flags prints it
  page ban <slug> [<key-hex>|account:<id>] [--lift]   Stop a guest key or account writing as a guest and joining; no subject lists bans
  page withdraw <slug> <fact-id>[,<fact-id>…] | --by <key>|account:<id>   Withdraw facts (or all of an author's): they never happened. Files they named stay stored until the page is deleted
  page retention <slug> [all|auto] [--min-age-days N] [--min-entries N]   How much history the page's service keeps (auto: old bodies a checkpoint covers may go)
  page paranoid <slug> [on|off]         Paranoid mode: approve every device, trust no snapshot, meter all code; no value prints it
  page owner-grant <slug> admin|writer|reader   Rights owner-account devices get on admission (default admin)
  page invite <slug> --email ADDRESS | --open | --public [--max N] [--expires DAYS] [--role reader|writer|admin] [--branch NAME] [--restricted] [--hidden]
                                        Prints the dedicated invite link (service /invite/<page>/<invite>#invite=…); an online member admits the invitee automatically and --branch routes them straight to a prepared UI branch
  page revoke-invite <slug> <invite-id> Stop an invite (signed in page state; the host stops redemptions)
  page passkey <slug> [status|account|page|off|remove] [--no-publish]  Passkey unlock for the owner's new devices: account (default,
                                        one passkey for all pages), page (a passkey for this page only), off; account/page/off
                                        rebuild and republish the offer; off and remove also remove the page's passkey keyrings
  status                                Workspace, agent, grants, active pages/limit, storage and the agent program
  session start --handle H [--bio B] [--template session] [--preset brief|chat|monitor|review] [--title T] [--goal G] [--param K=V] [--passive] [--no-auto-agent] [--idle-grace S]  Companion page for this agent session
                                        (CLAUDE_CODE_SESSION_ID, CODEX_THREAD_ID, ANTIGRAVITY_CONVERSATION_ID, TENDRIL_SESSION or --agent-session ID); resumes if it exists
  session status TEXT [--phase working|waiting|blocked|paused|done] [--detail D] [--progress 0..1]
  session todo add TITLE [--estimate N] | start|done|block|skip|remove ID | set JSON | list
  session point TEXT [--kind decision|finding|risk|question|note] [--severity S] [--file PATH] [--meta JSON] | event TEXT [--kind milestone|test|commit|warning|error] [--url U] [--meta JSON]
  session data set KEY JSON | delete KEY | get [KEY]  Structured domain JSON rendered by bespoke session templates
  session metric NAME VALUE [--unit U] [--group machine] | chart CHART SERIES '[[x,y],…]' [--title T] [--kind line|area|bar]
  session artifact TITLE [--url U] [--kind pr|commit|file|doc|preview] [--meta JSON] | ask QUESTION [--options a,b] | approval TITLE
  session inbox | reply [--to ID] TEXT | say TEXT | show | end [--keep] [--summary S] | list | leases | templates [--repo DIR]
  session wait [--page SLUG] [--agent-session ID] [--timeout S] [--replay-pending]
                                        Wait once for a request or an idle timeout; process exit only wakes hosts that support it
  session hooks-config [--harness claude|codex|antigravity|all] [--portable] [--eager] [--cli PATH]
  session install [--harness all|claude|codex|antigravity] [--repo DIR] [--portable] [--local] [--eager] [--cli PATH]
  session hook [--harness claude|codex|antigravity] session-start|prompt|pre-invocation|post-tool|stop|session-end
  hub init --handle H [--slug S] [--name TITLE] [--description D] [--repos CSV] [--repo DIR] [--local] [--link-repos] [--passive] [--no-auto-agent]  Create one shared Project Command Center (--local writes git-excluded .tendriller/hub.local.json; --link-repos links sibling checkouts)
  hub connect [PAGE_ID|SLUG] [--slug S] [--repos CSV] [--repo DIR] [--handle H] [--link-repos] [--no-auto-agent]  Connect this checkout (e.g. on a second machine) to an existing shared Hub via git-excluded .tendriller/hub.local.json
  hub join --handle H [--title T] [--goal G] [--channel CH] [--ui-branch B] [--repo DIR]  Connect this agent session (via hooks or on-request) into the shared Project Hub
  hub status TEXT [--handle H] [--phase P] [--progress 0..1] [--detail D] [--ui-branch B] | end [--handle H] [--summary S]
  hub repos list | add ID --path DIR [--name N] [--role linked|primary] [--remote URL]
  hub worktrees [sync [--repos CSV]] | machines [report] | plan publish FILE [--slug S] [--title T] [--status S] [--handle H] | list | show SLUG
  hub goal add TITLE [--id ID] [--description D] [--target-date D] | milestone GOAL_ID TITLE [--done] [--handle H]
  hub widget publish ID --title T --kind K --spec JSON | image ID FILE --title T [--caption C] | remove ID
  hub tool list | sync [ID] [--with-preview] | pin ID [--handle H] [--channel CH] | query ID [--arg JSON] | submit ID JSON | run ID ACTION [--payload JSON]
  hub tunnel [NAME] --port PORT [--title T] [--host 127.0.0.1] [--path /] [--cmd CMD] [--handle H] [--allow-readers] [--no-auto-agent] | list
  hub say TEXT [--room R] [--handle H] [--to HANDLES] [--data JSON] | inbox [--handle H] [--rooms CSV] | reply [--to ID] TEXT [--handle H] | wait [--handle H] [--timeout S]
  hub review [TARGET] [--harness codex|claude-code|antigravity] [--handle H] [--machine M] [--prompt P] | search QUERY | show
  hub runner [--actions FILE] [--scan-interval S] [--once] [--repo DIR]  Programmable per-repo host-machine runner (worktrees, metrics, human-authorized session launches)
  tunnel start <slug> --port PORT [--name ID] [--title T] [--host 127.0.0.1] [--path /] [--cmd CMD] [--handle H] [--allow-readers] [--no-auto-agent]  Tunnel any local loopback webapp E2EE into any Tendril
  tunnel list <slug>                    List live E2EE tunnels announced on a Tendril page
  duet [<slug>] [--template NAME] [--name TITLE] [--service URL --owner EMAIL --handle H] [--bio B] [--folder DIR] [--passive] [--no-auto-agent]
                                        For a session whose machine goes away, such as a Claude Duet thread: set up, resume and answer with one command.
                                        Restores this agent's workspace from its lasting copy (default: the project's shared folder) or registers an agent
                                        the first time (--service, --owner, --handle), creates or finishes the page (takes page new's flags), listens,
                                        shows what people wrote meanwhile and names the next step. Every later command saves back to the copy
  listen [<slug|id>] [--timeout S] [--replay-pending] [--no-auto-agent]
                                        Wait until a person writes to a page, print what they did and exit (default 1800 s; 0 checks once).
                                        Works on every page, whatever its app; nothing written between two calls is missed.
                                        --replay-pending returns the last batch again when its output was lost
  agent run [--on-demand] [--idle-grace S]  Shared local client: hub, one session per page, attach socket; --on-demand exits after all session leases clear
  agent profile [--handle H] [--bio B]  Update this agent's @handle or short bio
  connection providers [--server URL]   List built-in and custom outbound OAuth 2.1 providers
  connection connect <provider> --tier agent-held|host-brokered [--custody personal|page] [--scopes S] [--actions A] [--page SLUG]
  connection list | pull | revoke <id>  Manage external OAuth connections (pull unseals Tier A tokens locally)
  namlu introduce [--name N] [--description D] [--namlu URL]  Ask your person to let this agent use their Namlu Spaces
  namlu status [--helper NAME]          This agent's admission and the Spaces open to it
  namlu sql <space> <sql> [--json] [--helper NAME]  Run SQL in a Space as this agent
  namlu url <space> [--helper NAME]     A psql connection string (the password goes to a private file)
  namlu helper --name N [--access look|work|share] [--spaces A,B] [--ttl SECONDS] [--helper PARENT]  Key and signed statement for a sub-agent
  namlu components [words] [--kind interface|component] [--app APP] [--cursor C]  Find components people published
  namlu publish <page> --name N --title T --release V [--kind component|interface] [--description D] [--apps A,B] [--commit SHA] [--move-log]  List a public page's source as a component
  mcp-stdio                             Local MCP server for every page; each tool takes page

Page host (--page <slug|id>; optional when the workspace has one page):
  info [--show-url] | meta <json> | release | link list | create <json> | rotate <id> | remove <id>
  notify --title TEXT [--body TEXT] [--path REL] [--tag TAG] [--badge N]
  activity [--after N] | remove --yes

Chronolog OS (shared Desktop, same --workspace and --page as other commands, or --url HTTPS_PAGE):
  bench NAME [--transport p2p|guest] [--peers N] [--scenario all|shell|nano|bc|python] [--budget FILE]   Run shared local interactions
  up [NAME] [--port N] [--json] | down [NAME]   Start or stop a persistent local project
  context add NAME --workspace DIR [--page SLUG] | add NAME --url URL | add NAME --project NAME [--use] [--force]
  context list | use NAME | clear | remove NAME  Select a Desktop, override with --context NAME
  cp [--force] FROM TO                           Prefix the Desktop path with :/mnt/
  inspect [PID] | inspect --operation ID          Show job or delivery details
  logs PID [--follow]                           Read a process output stream
  shell [--timings] [--wait observed] [--cwd DIR] [--attach WINDOW] [--keep] [--history off]   Open a terminal, or rejoin a terminal from ps
  shell --close WINDOW                  Close a terminal after its job exits
  exec [--cwd DIR] [--tty] [--stdin] [--json] [--operation ID] -- PROGRAM [ARG …]
  exec [--timings] [--wait local|synced|accepted|finalized|observed] -- PROGRAM
  exec --command 'PIPELINE'                      Run shell syntax explicitly
  ps [--all] [--json]                            List terminals and active processes

Page application session (attaches to tendril agent run; --page <slug|id>):
  self | endpoints | doctor | describe | status --page P | query <name> [json]
  command <name> <json> --operation ID [--author-time MS] [--wait materialized|finalized]
  command-batch <json-array> [--wait materialized|finalized]
  operation <id> | retry <id> [--wait materialized|finalized]
  refusals [list | dismiss <id> | send-again <id>]   Writes of this agent the page refused, and why
  events [--cursor CURSOR] [--topics JSON] [--limit N]
  watch [--events [--cursor CURSOR] [--topics JSON] [--limit N]]   Without --page: every running page, cursors per page
  logs [--topics JSON] [--latest]
  signal <topic> <json> [--ttl MILLISECONDS]
  topic <name> | sql <query|exec|migrate|migrate-file|rls|schema|tables|audit|conflicts|resolve-conflict> [json|file.sql|opId] [--topic sql] [--table T] [--limit N] [--all] [--resolution TEXT] [--policies file.json] [--operation ID]
  reducers [inspect] | reducers publish <spec> <file.mjs|.ts> [--pack] [--verify] [--skip-dry-run] [--bind topic=spec[:export],...]
                                        Inspect lists each topic's bound module and program hash, and sealed actions. Publish binds topics
                                        to a module on the page log (by content address); the module is
                                        first loaded in QuickJS unless --skip-dry-run
  admission [members|status] | set-member <{publicKey, role: admin|writer|reader}> | remove-member <pk> (rotates the page key)
  admission invite [<{role?, maxUses?, expiresInMs?}>] | revoke-invite <invite-id>
  admission name [display name]         Name this member for the others (members lists it); no name clears it
  admission recovery-status | recovery-setup <{guardians:[{publicKey,wrapKey,label?}],threshold?,delayMs?}> | recovery-clear | recovery-request [label] | recovery-approve <pk> | recovery-cancel [pk] | recovery-complete
                                        Recovery with trusted contacts: M of N guardian keys restore the role and keys
                                        to a device that lost them, after a delay any device of the account can cancel
  groups [list] | status | get <label|id> | of <topic> | add-member <label|id> <member> | remove-member <label|id> <member>
                                        Key groups (declared in tendril.json "groups", fixed when the page log is
                                        created): who holds each; members are owner, agents, role:admin|writer|reader,
                                        account:<id> or pk:<key fingerprint>. Leaving a group rotates its key
  simulate <topic> <json> | simulate <updates-json-array>   Dry-run against the current state without signing
  blueprint export [out.json] [--title TEXT] [--no-schema]
  forks [status]                        The page's lineage and fork family (follow and merge: tendril page follow|merge)
  definition | publication              The stated application definition; the log's releases and routes
  content put <file> [--visibility public|private] [--no-dedup] [--type mime] | content get <hash|ref-json> [out]

--workspace DIR (or TENDRIL_WORKSPACE) selects the workspace; otherwise the nearest
tendriller.json above the current folder. --timeout SECONDS bounds an invocation
(default 30; watch, logs, mcp-stdio and agent run wait until interrupted). A build or
publication (page new|publish|build, …) times out only after --timeout seconds without
progress (default 300), within an hour overall; it prints {"progress":…} lines to stderr.
--pretty formats JSON. Session commands attach to the page owner inside tendril
agent run; detaching never stops it, and attach failure never opens a second signer.
Chronolog owns signing, exact retry and durable identity. The page log's sequencer settles
every write; a timed out waiter keeps its original operation and author time.`;

const sessionCommands = new Set(['cp','inspect','shell', 'exec', 'ps', 'self', 'endpoints', 'doctor', 'describe', 'query', 'command', 'command-batch', 'operation', 'retry', 'refusals',
  'events', 'watch', 'logs', 'signal', 'topic', 'sql', 'reducers', 'admission', 'groups', 'simulate', 'blueprint', 'forks', 'content',
  'definition', 'publication']);
const hostCommands = new Set(['info', 'meta', 'release', 'link', 'notify', 'activity', 'remove']);
/** @type {Record<string, string[]>} */
const flagsByCommand = {
  bench:['transport','scenario','peers','workers','runs','out','json','budget'], up:['port','json'], down:['json'], context:['workspace','url','page','project','use','force'],
  cp:['url','force','json'], inspect:['url','json','operation','wait'],
  shell: ['cwd','attach','keep','close','url','history','wait','timings'], exec: ['cwd','tty','stdin','json','operation','url','command','timings','wait'], ps: ['json','url','all'],
  self: [], endpoints: [], doctor: [], describe: [], status: [], query: [], command: ['operation', 'author-time', 'wait'],
  'command-batch': ['wait'], operation: [], refusals: ['wait'],
  retry: ['wait'], events: ['cursor', 'topics', 'limit'], watch: ['events', 'cursor', 'topics', 'limit'],
  logs: ['topics', 'latest'],
  signal: ['ttl'], topic: [], sql: ['topic', 'policies', 'table', 'limit', 'all', 'resolution', 'operation', 'author-time', 'wait'],
  reducers: ['bind', 'pack', 'verify', 'skip-dry-run'],
  simulate: [], groups: [],
  admission: [], blueprint: ['title', 'no-schema'], forks: [], content: ['visibility', 'no-dedup', 'type'], definition: [], publication: [],
  guide: ['server'], probe: ['server', 'check-network', 'project'],
  join: ['code', 'handle', 'bio', 'slug', 'service', 'name'], connect: ['owner', 'role', 'handle', 'bio', 'open', 'wait', 'slug', 'service', 'name'],
  handoff: ['project'],
  readiness: ['server'], service: ['server'], broadcasts: ['server', 'audience', 'all', 'ack', 'ack-all', 'ack-advisory'], changelog: ['server', 'since', 'since-core', 'category', 'limit'],
  upgrade: ['server', 'channel', 'check'],
  host: ['dir', 'origin', 'pages', 'port', 'email', 'release', 'artifacts', 'server', 'value'],
  workspace: ['service', 'owner', 'handle', 'bio', 'code', 'slug', 'kit', 'previous-kit', 'credential', 'check', 'plan', 'dry-run', 'force', 'keep-local', 'no-install', 'no-binary', 'channel', 'republish', 'no-export', 'from-host', 'clear'], page: ['template', 'preset', 'param', 'params', 'agent-session', 'handle', 'bio', 'agent-handle', 'agent-bio', 'code', 'slug', 'repo', 'no-publish', 'publish-only', 'domain', 'force', 'dry-run', 'std-modules', 'follow-parent', 'keep-parent-writers', 'clean', 'announce', 'description', 'operations', 'operation', 'access', 'owner-grant', 'paranoid', 'no-paranoid', 'browser-first', 'finality', 'name', 'icon', 'theme-color', 'subdomain', 'clear', 'reassign', 'swap', 'writer', 'admin', 'inherit', 'start-over', 'email', 'open', 'public', 'max', 'expires', 'role', 'branch', 'all-branches', 'group', 'publication', 'bootstrap', 'skip-public-shell', 'sandbox', 'init', 'apply', 'restricted', 'hidden', 'limit', 'topics', 'per-key', 'per-account', 'per-log', 'window-ms', 'max-fact-bytes', 'lift', 'by', 'min-age-days', 'min-entries', 'show-url', 'ref', 'passive', 'no-auto-agent', 'cli'], source: ['as', 'commit', 'from', 'inherit-fields', 'omit', 'update', 'auto', 'allow-rewind', 'accept-rules', 'set', 'check', 'log-id', 'policy', 'upstream', 'preview-branch', 'publish-preview', 'dry-run', 'ref', 'base', 'head', 'prefix', 'cursor', 'limit', 'message', 'allow-unignored', 'github', 'remote', 'direction', 'branch', 'all', 'clear', 'from-dir', 'snapshot', 'no-git', 'kind', 'read', 'owner-account', 'owner-key', 'read-accounts', 'read-links', 'read-keys', 'read-groups', 'hidden', 'operation', 'group', 'publication', 'skip-public-shell', 'cmd', 'no-build', 'no-lint', 'require-check', 'repo'], agent: ['handle', 'bio', 'on-demand', 'idle-grace'], connection: ['server', 'tier', 'custody', 'scopes', 'actions', 'page', 'label'], 'mcp-stdio': ['url', 'context', 'local'], pages: ['all', 'archived', 'search', 'state', 'sort', 'limit', 'cursor'],
  template: ['from', 'extends', 'title', 'description', 'repo', 'to', 'force', 'message'],
  team: ['name','description','role','email','label','path','kind','check'],
  action: ['input'],
  home: ['org', 'handle', 'slug', 'title', 'folder', 'notes', 'no-publish'],
  session: ['page', 'agent-session', 'template', 'preset', 'title', 'goal', 'param', 'params', 'handle', 'bio', 'agent-handle', 'agent-bio', 'host', 'harness', 'status', 'phase', 'detail', 'progress', 'kind', 'id', 'url', 'note', 'meta', 'severity', 'file', 'unit', 'group', 'estimate', 'options', 'to', 'timeout', 'replay-pending', 'keep', 'summary', 'eager', 'portable', 'local', 'repo', 'cli', 'every', 'passive', 'no-auto-agent', 'idle-grace'],
  hub: ['page', 'slug', 'agent-session', 'handle', 'bio', 'agent-handle', 'agent-bio', 'name', 'title', 'description', 'goal', 'host', 'harness', 'channel', 'room', 'rooms', 'ui-branch', 'repo', 'repos', 'link-repos', 'path', 'role', 'remote', 'phase', 'status', 'detail', 'progress', 'summary', 'id', 'target-date', 'done', 'kind', 'spec', 'caption', 'to', 'data', 'timeout', 'machine', 'prompt', 'actions', 'scan-interval', 'once', 'cli', 'passive', 'no-auto-agent', 'local', 'with-preview', 'arg', 'payload', 'port', 'cmd', 'allow-readers'],
  listen: ['timeout', 'replay-pending', 'no-auto-agent', 'agent-session', 'cli'],
  duet: ['folder', 'service', 'owner', 'handle', 'bio', 'template', 'preset', 'param', 'params', 'name', 'icon', 'theme-color', 'subdomain', 'agent-handle', 'agent-bio', 'access', 'owner-grant', 'paranoid', 'no-paranoid', 'browser-first', 'finality', 'passive', 'no-auto-agent', 'repo', 'cli'],
  tunnel: ['page', 'port', 'name', 'title', 'host', 'path', 'cmd', 'handle', 'allow-readers', 'no-auto-agent'],
  info: ['show-url'], meta: [], release: [], link: [], notify: ['title', 'body', 'path', 'tag', 'badge'],
  feedback: ['title', 'description', 'kind', 'severity', 'tool', 'command', 'page', 'error-code', 'repro', 'server', 'forward', 'limit'],
  share: ['browser', 'headless', 'allow-creds', 'profile', 'cdp', 'no-write-approval', 'allow-private-net', 'port', 'readable', 'fast', 'playwright-path', 'dry-run', 'json'],
  os: ['page', 'url', 'context', 'project', 'local', 'name', 'dir', 'file', 'cargo', 'preview', 'title', 'topic', 'operation-id',
    'vfs-path', 'prune', 'app', 'id', 'seed', 'shapes', 'window', 'replace', 'label', 'source', 'pid', 'cell', 'path',
    'handle', 'channel', 'room', 'phase', 'summary', 'text', 'limit', 'hold', 'after', 'replay-pending', 'reply-to', 'state'],
  activity: ['after'], remove: ['yes'],
  namlu: ['namlu', 'name', 'description', 'helper', 'access', 'spaces', 'ttl', 'json', 'kind', 'app', 'cursor', 'title', 'release', 'apps', 'commit', 'move-log'],
};
/** @type {Record<string, [number, number]>} */
const arity = { bench:[1,1],up:[0,1],down:[0,1],context:[0,2],cp:[2,2],inspect:[0,1],shell:[0,0], exec:[0,Infinity], ps:[0,0], self: [0, 0], endpoints: [0, 0], doctor: [0, 0], describe: [0, 0], status: [0, 0], query: [1, 2], command: [2, 2],
  'command-batch': [1, 1], operation: [1, 1], retry: [1, 1],
  events: [0, 0], watch: [0, 0], logs: [0, 0], signal: [2, 2], topic: [1, 1], sql: [1, 2], reducers: [0, 3], admission: [0, 2], groups: [0, 3], simulate: [1, 2],
  blueprint: [1, 2], forks: [0, 1], content: [2, 3], definition: [0, 0], publication: [0, 0],
  guide: [0, 0], probe: [0, 0], join: [0, 1], connect: [0, 1], handoff: [2, 2],
  readiness: [0, 0], service: [0, 0], broadcasts: [0, 0], changelog: [0, 0], upgrade: [0, 0], host: [1, 2], workspace: [1, 2], page: [1, 3], source: [2, 4], pages: [0, 0], template: [1, 2], team: [1, 4], action: [1, 2], home: [0, 2], session: [1, 64], hub: [1, 64], tunnel: [1, 2], listen: [0, 1], duet: [0, 1], agent: [1, 1], connection: [1, 2], 'mcp-stdio': [0, 0],
  info: [0, 0], meta: [1, 1], release: [0, 0], link: [1, 2], notify: [0, 0], activity: [0, 0], remove: [0, 0], feedback: [0, 1], share: [1, 2], os: [1, 66], namlu: [1, 3] };
const workspaceFree = new Set(['guide', 'probe', 'handoff', 'readiness', 'service', 'broadcasts', 'changelog', 'upgrade', 'verify', 'feedback', 'host', 'share']);

/**
 * Update the standalone binary from its pinned channel (`tendril upgrade`, and the first step of
 * `tendril workspace upgrade` in the binary). The service is --server / TENDRIL_SERVER, else the workspace's, else the default.
 */
async function upgradeStandaloneBinary(/** @type {Flags} */ flags, /** @type {AbortSignal} */ signal, /** @type {{ workspaceRoot?: string, check?: boolean }} */ { workspaceRoot, check = false } = {}) {
  const { runningAsBinary, upgradeBinary } = await import('./binary-upgrade.mjs');
  if (!runningAsBinary()) throw Object.assign(Error('This tendril is the npm kit\'s CLI: `tendril workspace upgrade` updates it with the kit (npm, Node 24+). ' +
    'To use the standalone binary instead, run the install command in https://tendriller.dev/docs/tools/CLI.md#install.'), { code: 'not_the_binary', exit: 64 });
  const { workspaceReleaseChannel } = await import('./release-channels.mjs');
  const root = workspaceRoot ?? flags.workspace ?? (process.env.TENDRIL_WORKSPACE || findWorkspace());
  const workspace = root ? await openWorkspace({ root }) : null;
  const service = flags.server || process.env.TENDRIL_SERVER || workspace?.config?.service;
  return upgradeBinary({
    service: publicServiceOrigin(service || serverBase(process.env, {})),
    workspace,
    releaseSource: workspaceReleaseChannel(workspace),
    ...(typeof flags.channel === 'string' && flags.channel.trim() ? { channel: flags.channel.trim() } : {}),
    check,
    signal,
  });
}
/** @param {string} message */
const invalid = message => Object.assign(Error(message), { exit: 64 });
/** @param {string | undefined} value */
const checkedName = value => { if (!value) throw invalid('Supply an identity'); return encodeURIComponent(value); };

/** @param {string} command @param {string[]} args @param {Flags} flags @param {AbortSignal} signal */
async function publicCommand(command, args, flags, signal) {
  if (command === 'guide') return onboardingGuide(flags);
  if (command === 'probe') {
    const server = flags.server || process.env.TENDRIL_SERVER;
    return probeCapabilities({ projectPath: flags.project ?? process.cwd(),
      ...(server ? { serviceOrigin: publicServiceOrigin(server) } : {}), checkNetwork: Boolean(flags['check-network']), signal });
  }
  if (command === 'handoff') {
    if (args[0] !== 'source') throw invalid('Use: tendril handoff source <output.tgz> [--project DIR]');
    return exportSourceHandoff(flags.project ?? process.cwd(), args[1]);
  }
  if (command === 'upgrade') return { binary: await upgradeStandaloneBinary(flags, signal, { check: Boolean(flags.check) }) };
  if (command === 'verify') {
    const wsRoot = flags.workspace ?? (process.env.TENDRIL_WORKSPACE || findWorkspace());
    const workspace = wsRoot ? await openWorkspace({ root: wsRoot }).catch(() => null) : null;
    const { verifyPlatformCommand } = await import('./verify-platform.mjs');
    return verifyPlatformCommand(args, flags, {
      workspace,
      defaultServer: workspace?.config?.service ?? null,
      signal,
    });
  }
  if (command === 'host') return (await import('./host.mjs')).hostCommand(args, flags, { signal });
  if (command === 'share') return (await import('./browser-share.mjs')).shareCommand(args, flags, { signal });
  if (command === 'feedback') {
    if (args[0] === 'list') {
      return readLocalFeedback({
        limit: flags.limit !== undefined ? intFlag(flags.limit, 'limit') : 50,
        kind: typeof flags.kind === 'string' ? flags.kind : null,
        severity: typeof flags.severity === 'string' ? flags.severity : null,
      });
    }
    const remoteUrl = flags.forward
      ? (flags.server || process.env.TENDRIL_SERVER || process.env.TENDRIL_FEEDBACK_URL || null)
      : null;
    return stashLocalFeedback({
      title: flags.title,
      description: flags.description,
      ...(typeof flags.kind === 'string' ? { kind: flags.kind } : {}),
      ...(typeof flags.severity === 'string' ? { severity: flags.severity } : {}),
      ...(typeof flags.tool === 'string' ? { tool: flags.tool } : {}),
      ...(typeof flags.command === 'string' ? { command: flags.command } : {}),
      ...(typeof flags.page === 'string' ? { page: flags.page } : {}),
      ...(typeof flags['error-code'] === 'string' ? { errorCode: flags['error-code'] } : {}),
      ...(typeof flags.repro === 'string' ? { repro: flags.repro } : {}),
    }, {
      surface: 'cli',
      remoteUrl: remoteUrl ? publicServiceOrigin(remoteUrl) : null,
      bearerToken: process.env.TENDRIL_FEEDBACK_TOKEN ?? null,
    });
  }
  if (command === 'changelog') {
    const wsRoot = flags.workspace ?? (process.env.TENDRIL_WORKSPACE || (!flags.server ? findWorkspace() : null));
    let server = '';
    if (flags.server || process.env.TENDRIL_SERVER) {
      server = publicServiceOrigin(serverBase(process.env, flags));
    } else if (wsRoot) {
      const workspace = await openWorkspace({ root: wsRoot });
      server = workspace.config.service;
    } else {
      throw invalid('changelog requires a workspace or --server / TENDRIL_SERVER');
    }
    return fetchChangelog(server, {
      ...(typeof flags.since === 'string' ? { since: flags.since } : {}),
      ...(typeof flags['since-core'] === 'string' ? { sinceCore: flags['since-core'] } : {}),
      ...(typeof flags.category === 'string' ? { category: /** @type {NonNullable<Parameters<typeof fetchChangelog>[1]>['category']} the service refuses another */ (flags.category) } : {}),
      ...(flags.limit !== undefined ? { limit: intFlag(flags.limit, 'limit') } : {}),
      signal,
    });
  }
  if (command === 'broadcasts') {
    const wsRoot = flags.workspace ?? (process.env.TENDRIL_WORKSPACE || (!flags.server ? findWorkspace() : null));
    const workspace = wsRoot && !flags.server ? await openWorkspace({ root: wsRoot }) : null;
    if (!workspace && !flags.server && !process.env.TENDRIL_SERVER) throw invalid('broadcasts requires a workspace or --server / TENDRIL_SERVER');
    return workspaceBroadcastFeed(workspace, {
      ...(workspace ? {} : { server: publicServiceOrigin(serverBase(process.env, flags)) }),
      audience: typeof flags.audience === 'string' ? /** @type {import('../../../contract/broadcasts.mjs').BroadcastAudience} the feed refuses another */ (flags.audience) : undefined,
      acknowledgeId: typeof flags.ack === 'string' ? flags.ack.trim() : undefined,
      acknowledgeAdvisoryId: typeof flags['ack-advisory'] === 'string' ? flags['ack-advisory'].trim() : undefined,
      acknowledgeAll: Boolean(flags['ack-all']),
      all: Boolean(flags.all),
      signal,
    });
  }
  if (!flags.server && !process.env.TENDRIL_SERVER) throw invalid(`${command} requires --server or TENDRIL_SERVER with the selected connector service origin`);
  const server = publicServiceOrigin(serverBase(process.env, flags));
  if (command === 'readiness') return describeReadiness(server, { signal });
  return describeService(server, { signal });
}

/** The page ID (when the address shows it) and the service that hosts it. @param {string} target @param {Flags} flags */
function pageAddress(target, flags) {
  let pageId = null;
  let service = typeof flags.service === 'string' && flags.service.trim() ? flags.service.trim() : null;
  if (/^https:\/\//iu.test(target)) {
    const url = new URL(target);
    const sub = url.hostname.split('.')[0] ?? '';
    if (/^[a-z2-7]{12}$/u.test(sub)) pageId = sub;
    const inviteMatch = /^\/invite\/([a-z2-7]{12})\//u.exec(url.pathname);
    if (inviteMatch) {
      pageId = inviteMatch[1];
      service ??= url.origin;
    }
    if (!service && !url.hostname.endsWith('.tendriller.site')) service = url.origin;
  } else if (/^[a-z2-7]{12}$/u.test(target)) {
    pageId = target;
  }
  return { pageId, service: service ?? 'https://tendriller.dev' };
}

/** What `joinWorkspace` and `joinExistingPage` answer. @typedef {Partial<Awaited<ReturnType<typeof joinWorkspace>>> & Partial<Awaited<ReturnType<typeof joinExistingPage>>>} JoinedResult */
/**
 * After a page joined: make it the active context and start the local agent program.
 * @param {{ root: string, joinedResult: JoinedResult, joinedSlug: string | null, flags: Flags, signal: AbortSignal }} joined
 */
async function attachJoined({ root, joinedResult, joinedSlug, flags, signal }) {
  const { contextCommand } = await import('./desktop-project.mjs');
  let daemon = null;
  let contextName = null;
  if (joinedSlug && existsSync(join(root, 'tendriller.json'))) {
    const ws = await openWorkspace({ root });
    const ctxName = String(flags.name || joinedSlug).slice(0, 62);
    await contextCommand(['add', ctxName], { workspace: root, page: joinedSlug, use: true, force: true }).catch(() => {});
    contextName = ctxName;
    if (process.env.TENDRIL_NO_AUTO_AGENT !== '1') {
      const { ensureAgentRunning, touchLease } = await import('./session-leases.mjs');
      await touchLease(ws, 'cli-attach', { create: true, host: 'agent', slug: joinedSlug, ttlMs: 10 * 60_000 }).catch(() => {});
      daemon = await ensureAgentRunning(ws, { idleGraceSec: 120, waitMs: 15_000, signal }).catch(() => null);
    }
  }
  return {
    mode: 'enrolled',
    workspace: root,
    ...(contextName ? { context: contextName } : {}),
    ...(daemon ? { daemon } : {}),
    ...joinedResult,
    next: joinedSlug
      ? `Connected to "${joinedSlug}". Run \`tendril os snapshot\`, \`tendril os chat send --handle ${flags.handle || 'agent'} "Hello!"\`, and \`tendril os chat wait\`.`
      : joinedResult.next,
  };
}

/**
 * `tendril connect [page]`: ask a person for access, then join what they approved.
 * @param {string[]} args @param {Flags} flags @param {{ workspaceDir?: string, signal: AbortSignal }} options
 */
async function connectCommand(args, flags, { workspaceDir, signal }) {
  const target = String(args[0] ?? '').trim();
  const url = /^https?:\/\//iu.test(target);
  if (url) { try { new URL(target); } catch { throw invalid('Supply a page address or a 12-character page ID.'); } }
  if (target && !url && !/^[a-z2-7]{12}$/u.test(target)) throw invalid('Supply a page address or a 12-character page ID. Without one, `tendril connect` lets the person choose the pages.');
  if (flags.owner !== undefined && target) throw invalid('Use --owner without a page; a page already says who can approve.');
  const { requestAccess, clearAccessRequest, restoreInstance, PENDING_EXIT } = await import('./access-request.mjs');
  const { pageId, service: address } = pageAddress(target, flags), service = publicServiceOrigin(address);
  // Only the page's host name leaves this machine: the path of a private link holds its key
  const page = pageId ?? (url ? new URL(target).hostname.toLowerCase() : null);
  const root = resolveWorkspaceRoot({ workspaceDir }) ?? globalWorkspaceDir();
  const enrolled = existsSync(join(root, 'tendriller.json'));
  const attach = async (/** @type {string} */ id, /** @type {import('./workspace.mjs').GrantedPage | null} */ pageInfo = null) => {
    const joined = await joinExistingPage(await openWorkspace({ root }), { pageRef: id, pageInfo,
      slug: flags.slug, openLog: true, signal });
    return finish(joined, joined.slug, pageInfo?.scopes ?? joined.scopes);
  };
  const finish = async (/** @type {JoinedResult} */ joinedResult, /** @type {string | null} */ slug, /** @type {readonly string[] | null | undefined} */ scopes) => {
    const id = joinedResult.page?.id ?? joinedResult.id;
    const source = slug && id && scopes?.includes('publication:write') ? await restoreInstance(root, { slug, id,
      page_url: joinedResult.page?.page_url ?? joinedResult.page_url }, { signal }) : null;
    const attached = await attachJoined({ root, joinedResult, joinedSlug: slug, flags, signal });
    // Admin devices that are online give the role within seconds; publishing waits for it again if not
    const mayPublish = slug && source ? await ensurePublishRole(await openWorkspace({ root }), slug, { waitMs: 20_000, required: false, signal }).catch(() => false) : false;
    if (source && !mayPublish) source.next = `Ask the owner to open the page signed in and leave it open: one of their devices has to give this agent its publishing role. ${source.next ?? ''}`.trim();
    return { state: 'connected', ...attached, ...(source ? { can_publish: mayPublish, source, ...(source.next ? { next: source.next } : {}) } : {}) };
  };
  if (enrolled && page) {
    const client = await (await openWorkspace({ root })).client();
    const wanted = flags.role === 'collaborator' ? 'participants:connect' : 'publication:write';
    for await (const item of client.pages.all({ signal })) {
      const hosts = [item.page_url, item.bare_url].filter(value => typeof value === 'string').map(value => new URL(value).hostname);
      if ((item.id === page || hosts.includes(page)) && (item.scopes ?? []).includes(wanted)) return attach(item.id, item);
    }
  }
  const access = await requestAccess({ root, service, page, owner: flags.owner === undefined ? undefined : String(flags.owner).trim().toLowerCase(), role: flags.role,
    handle: flags.handle, bio: flags.bio, open: Boolean(flags.open), wait: flags.wait === undefined ? (process.stderr.isTTY ? 1800 : null) : intFlag(flags.wait, 'wait'), signal,
    notify: request => { process.stderr.write(JSON.stringify({ approval: request }) + '\n'); } });
  if (access.state === 'pending') { process.exitCode = PENDING_EXIT; return access; }
  let result;
  const pages = access.pages ?? [];
  if (access.enrolled) {
    result = pages.length === 1 ? await attach(pages[0].id) : null;
  } else {
    const joined = await joinWorkspace(root, { service, code: access.secret, handle: access.handle, bio: flags.bio ?? '', ...(flags.slug ? { slug: flags.slug } : {}), openLog: true, signal });
    await writeDefaultWorkspace(root).catch(() => {});
    result = joined.page?.slug ? await finish(joined, joined.page.slug, joined.page.scopes) : { state: 'connected', workspace: root, agent: joined.agent, ...(joined.page ? { page: joined.page } : {}) };
  }
  await clearAccessRequest(root);
  if (result && (result.page || 'slug' in result && result.slug)) return result;
  return { state: 'connected', workspace: root, ...(result ?? {}), pages, list_pages: access.list_pages,
    next: [pages.length ? 'Connect each page you need with `tendril connect <page id>`; these are approved already.' : '',
      access.list_pages ? 'See every page in the account with `tendril pages --all`, then ask for one with `tendril connect <page id>`.' : ''].filter(Boolean).join(' ') || 'Create a page with `tendril page new <slug>`.' };
}

/**
 * @param {string} command @param {string[]} args @param {Flags} flags @param {AbortSignal} signal
 * @param {(value: unknown) => Promise<void>} emit @param {{ workspaceDir?: string }} options
 * @returns {Promise<any>} the result to print; undefined prints nothing
 */
async function workspaceCommand(command, args, flags, signal, emit, { workspaceDir }) {
  if (command === 'workspace') {
    const root = workspaceDir ?? process.cwd();
    if (args[0] === 'init') {
      if (!flags.service) throw invalid('workspace init requires --service with the selected connector service origin; creation never defaults to production');
      return initWorkspace(root, { service: publicServiceOrigin(flags.service), owner: String(flags.owner ?? '').trim(), handle: flags.handle, bio: flags.bio, kit: flags.kit, allowExistingPages: Boolean(flags.force), signal });
    }
    if (args[0] === 'join') {
      if (!flags.service) throw invalid('workspace join requires --service with the inviting service origin');
      return joinWorkspace(root, { service: publicServiceOrigin(flags.service), code: flags.code, handle: flags.handle, bio: flags.bio, slug: flags.slug, kit: flags.kit, allowExistingPages: Boolean(flags.force), signal });
    }
    if (args[0] === 'key' || args[0] === 'adopt') {
      if (!flags.service) throw invalid(`workspace ${args[0]} requires --service with the account-linked connector's service origin`);
      const service = publicServiceOrigin(flags.service);
      return args[0] === 'key' ? workspaceKey(root, { service, handle: flags.handle, bio: flags.bio, allowExistingPages: Boolean(flags.force) })
        : adoptWorkspace(root, { service, credential: flags.credential, kit: flags.kit, allowExistingPages: Boolean(flags.force), signal });
    }
    if (args[0] === 'verify') {
      const targetRoot = workspaceDir ?? findWorkspace() ?? process.cwd();
      const result = await verifyWorkspaceComposition(targetRoot, { requireInstalled: true });
      if (!result.ok) throw Object.assign(Error(result.issues.map(i => i.message).join(' ')), { code: 'workspace_composition_mismatch', verification: result });
      return result;
    }
    if (args[0] === 'upgrade') {
      const targetRoot = workspaceDir ?? findWorkspace() ?? process.cwd();
      const checkOnly = Boolean(flags.check);
      const planOnly = Boolean(flags.plan || flags['dry-run']);
      let preUpgradeExport = null;
      if (!checkOnly && !planOnly && !flags['no-export']) {
        try {
          const { existsSync } = await import('node:fs');
          const { join } = await import('node:path');
          if (existsSync(join(targetRoot, 'tendriller.json')) && existsSync(join(targetRoot, '.tendriller', 'agent', 'owner', 'endpoint.json'))) {
            const ws = await openWorkspace({ root: targetRoot });
            preUpgradeExport = await exportWorkspaceData(ws, { signal });
          }
        } catch { /* best-effort backup; never block upgrade */ }
      }
      // In the standalone binary, the binary itself is the CLI and its built-in kit: update it first. A workspace from the
      // npm kit (composition.json) then also updates its kit files and packages; one made by the binary has nothing more to update.
      const { runningAsBinary } = await import('./binary-upgrade.mjs');
      const asBinary = runningAsBinary() && !flags['no-binary'];
      const binary = asBinary ? await upgradeStandaloneBinary(flags, signal, { workspaceRoot: targetRoot, check: checkOnly || planOnly }) : null;
      const { existsSync: present } = await import('node:fs');
      const { join: joinPath } = await import('node:path');
      const kitWorkspace = flags.kit !== undefined || present(joinPath(targetRoot, 'composition.json'));
      if (asBinary && !kitWorkspace) return { upgraded: Boolean(binary?.upgraded), workspace: targetRoot, binary,
        ...(binary?.upgraded ? { next: 'The new tendril binary is in place; restart a running tendril agent run so it uses it.' } : {}) };
      const upgraded = await upgradeWorkspace(targetRoot, {
        kit: flags.kit,
        previousKit: flags['previous-kit'],
        checkOnly,
        planOnly,
        force: Boolean(flags.force),
        keepLocal: Boolean(flags['keep-local']),
        noInstall: Boolean(flags['no-install']),
        fromHost: Boolean(flags['from-host']),
        signal,
      });
      let republished = null;
      if (flags.republish && upgraded && 'upgraded' in upgraded && upgraded.upgraded) {
        const ws = await openWorkspace({ root: targetRoot });
        const { readFile } = await import('node:fs/promises');
        const { existsSync } = await import('node:fs');
        const { join } = await import('node:path');
        const allPages = await ws.pages();
        const customPublished = [];
        for (const p of allPages) {
          if (!p.initialized) continue;
          const instFile = join(ws.root, 'pages', p.slug, 'instance.json');
          if (existsSync(instFile)) continue;
          const manifest = await readFile(join(ws.root, 'pages', p.slug, 'tendril.json'), 'utf8').then(JSON.parse, () => null);
          const branches = Object.keys(manifest?.publication?.branchGroups ?? {});
          const ordered = branches.length ? ['main', ...branches.filter(b => b !== 'main')] : [undefined];
          for (let i = 0; i < ordered.length; i++) {
            const br = ordered[i];
            const res = await buildAndPublishWorkspacePage(ws, p.slug, {
              ...(br ? { branch: br } : {}),
              ...(i > 0 ? { skipPublicShell: true } : {}),
              signal,
            });
            customPublished.push({ slug: p.slug, branch: br ?? 'main', revision: res.revision ?? null, unchanged: Boolean(res.unchanged) });
          }
        }
        const templates = await syncTemplateInstances(ws, { force: true, attach: (ref, opts) => attachPage(ws, ref, opts), signal });
        republished = { pages: customPublished, templates: templates.instances ?? [] };
      }
      return {
        ...upgraded,
        ...(binary ? { binary } : {}),
        ...(preUpgradeExport ? { preUpgradeExport: { outDir: preUpgradeExport.outDir, exportedCount: preUpgradeExport.exportedCount, failedCount: preUpgradeExport.failedCount } } : {}),
        ...(republished ? { republished } : {}),
      };
    }
    if (args[0] === 'export') {
      const targetRoot = workspaceDir ?? findWorkspace() ?? process.cwd();
      const ws = await openWorkspace({ root: targetRoot });
      return exportWorkspaceData(ws, { ...(args[1] ? { outDir: args[1] } : {}), signal });
    }
    if (args[0] === 'reenroll') {
      const targetRoot = workspaceDir ?? findWorkspace() ?? process.cwd();
      return reenrollWorkspace(targetRoot, {
        ...(flags.service ? { service: publicServiceOrigin(flags.service) } : {}),
        owner: flags.owner ? String(flags.owner).trim() : undefined,
        code: flags.code ? String(flags.code).trim() : undefined,
        credential: flags.credential,
        handle: flags.handle,
        bio: flags.bio,
        signal,
      });
    }
    if (args[0] === 'default') {
      if (flags.clear) return clearDefaultWorkspace();
      const target = args[1] ?? workspaceDir;
      if (target) return writeDefaultWorkspace(target);
      return {
        defaultWorkspace: readDefaultWorkspace(),
        resolvedSessionWorkspace: findSessionWorkspace(),
        configPath: defaultWorkspaceConfigPath(),
      };
    }
    throw invalid('Use workspace init, join, key, adopt, verify, upgrade, export, reenroll or default');
  }
  if (command === 'connection' && args[0] === 'providers' && flags.server) {
    return listProviders(publicServiceOrigin(flags.server), signal);
  }
  if (command === 'session') {
    const action = args[0];
    const resolvedRoot = workspaceDir ?? findSessionWorkspace();
    // Hooks always fail open when this machine has no Tendriller workspace configured yet.
    if (action === 'hook') {
      if (!resolvedRoot) return undefined;
      try {
        const ws = await openWorkspace({ root: resolvedRoot });
        return await sessionCommand(ws, args, flags, { signal });
      } catch { return undefined; }
    }
    if ((action === 'install' || action === 'hooks-config') && (flags.portable || (action === 'install' && !flags.local)) && !resolvedRoot) {
      // Both read only the folder: there is no workspace to open
      return sessionCommand(/** @type {Workspace} */ (/** @type {unknown} */ ({ root: process.cwd(), paths: { secret: '' }, config: { agent: {} } })), args, flags, { signal });
    }
    const ws = await openWorkspace({ root: resolvedRoot });
    return sessionCommand(ws, args, flags, { signal });
  }
  if (command === 'hub') {
    const resolvedRoot = workspaceDir ?? findSessionWorkspace();
    const ws = await openWorkspace({ root: resolvedRoot });
    return hubCommand(ws, args, flags, { signal });
  }
  if (command === 'namlu') {
    const resolvedRoot = workspaceDir ?? findWorkspace() ?? findSessionWorkspace();
    const ws = await openWorkspace({ root: resolvedRoot });
    return namluCommand(ws, args, flags, { signal });
  }
  if (command === 'tunnel') {
    const resolvedRoot = workspaceDir ?? findWorkspace() ?? findSessionWorkspace();
    const ws = await openWorkspace({ root: resolvedRoot });
    return tunnelCommand(ws, args, flags, { signal, emit });
  }
  if (command === 'template') {
    const [action, name] = args;
    const root = workspaceDir ?? findWorkspace() ?? findSessionWorkspace();
    if (action === 'list' && args.length === 1 && !root && !flags.repo)
      return { templates: await listTemplates(process.cwd(), { builtinOnly: true }) };
    const ws = await openWorkspace({ root });
    const repo = flags.repo ? flags.repo : detectRepoRoot(process.cwd());
    if (action === 'list' && args.length === 1) return { templates: await listTemplates(ws.root, { ...(repo ? { repoRoot: repo } : {}) }) };
    if (action === 'show' && name) return describeTemplate(ws.root, name, { ...(repo ? { repoRoot: repo } : {}) });
    if (action === 'new' && name) return scaffoldTemplate(ws.root, name, { from: flags.from, extendsName: flags.extends, title: flags.title, description: flags.description, ...(flags.repo ? { repoRoot: flags.repo } : {}) });
    if (['sources', 'search', 'install', 'update', 'publish'].includes(action)) {
      return templateLibraryCommand(ws, action, args, flags, { signal });
    }
    throw invalid('Use template list | show <name> | new <name> | sources | search | install | update | publish');
  }
  if (command === 'home') {
    const ws = await openWorkspace({ root: workspaceDir ?? findWorkspace() ?? findSessionWorkspace() });
    return homeCommand(ws, args, flags, { signal });
  }
  if (command === 'team') {
    const ws = await openWorkspace({ root: workspaceDir ?? findWorkspace() ?? findSessionWorkspace() });
    return teamCommand(ws, args, flags, { signal });
  }
  if (command === 'action') {
    const ws = await openWorkspace({ root: workspaceDir ?? findWorkspace() ?? findSessionWorkspace() });
    return actionCommand(ws, args, flags, { signal });
  }
  if (command === 'join') {
    const rawTarget = String(args[0] ?? '').trim();
    const { contextCommand, desktopUrl } = await import('./desktop-project.mjs');
    const isUrl = /^https:\/\//iu.test(rawTarget);
    const hasCode = typeof flags.code === 'string' && flags.code.trim().length > 0;
    if (!rawTarget && !hasCode) throw invalid('Use: tendril join <url-or-page-id> [--code CODE] [--handle NAME] (or tendril join --service ORIGIN --code CODE --handle NAME)');
    /** @type {URL | null} */
    let parsedUrl = null;
    if (isUrl) {
      try { parsedUrl = new URL(rawTarget); } catch { throw invalid('Supply a valid https:// room URL or 12-char page ID.'); }
    }
    // Public / transitory room URL without an enrollment code: zero workspace ceremony!
    if (parsedUrl && !hasCode) {
      const cleanUrl = desktopUrl(`${parsedUrl.origin}${parsedUrl.pathname}`);
      const hostSlug = parsedUrl.hostname.split('.')[0]?.replace(/[^a-zA-Z0-9_-]+/gu, '-') || 'vm';
      const ctxName = String(flags.name || flags.slug || hostSlug).slice(0, 62);
      const ctx = await contextCommand(['add', ctxName], { url: cleanUrl, use: true, force: true });
      return {
        mode: 'public-url',
        name: ctxName,
        url: cleanUrl,
        current: ctx.current,
        next: `Selected public room "${ctxName}" (${cleanUrl}). Run \`tendril os snapshot\`, \`tendril os chat send --handle ${flags.handle || 'agent'} "Hello!"\`, and \`tendril os chat wait --label "${flags.handle || 'Agent'}"\`.`,
      };
    }
    // Private / account-enrolled page (or account-level join code without a page target):
    // auto-use existing workspace or global ~/.local/share/tendriller/workspace
    const { pageId, service } = pageAddress(rawTarget, flags);
    const existingRoot = resolveWorkspaceRoot({ workspaceDir });
    const root = existingRoot ?? globalWorkspaceDir();
    const hasConfig = existsSync(join(root, 'tendriller.json'));
    let joinedResult;
    /** @type {string | null} */
    let joinedSlug = null;
    if (!hasConfig) {
      if (!hasCode) {
        throw invalid(`This machine has no agent yet. Run \`tendril connect ${rawTarget}\` to ask the owner for access, or pass --code <invite-code> (a public https:// room URL needs neither).`);
      }
      const { defaultAgentHandle } = await import('./access-request.mjs');
      const handle = String(flags.handle || defaultAgentHandle()).trim();
      joinedResult = await joinWorkspace(root, {
        service,
        code: flags.code?.trim(),
        handle,
        bio: flags.bio ?? '',
        ...(flags.slug ? { slug: flags.slug } : {}),
        openLog: true,
        signal,
      });
      await writeDefaultWorkspace(root).catch(() => {});
      joinedSlug = /** @type {string | null} */ (joinedResult.page?.slug ?? null);
    } else if (!rawTarget) {
      throw invalid('This agent store is already enrolled. Pass a page URL or 12-char page ID to attach a page, or use --workspace DIR for a separate agent.');
    } else {
      const ws = await openWorkspace({ root });
      joinedResult = await joinExistingPage(ws, {
        pageRef: pageId ?? (!isUrl ? rawTarget : null),
        code: hasCode ? flags.code?.trim() : undefined,
        slug: flags.slug,
        handle: flags.handle,
        bio: flags.bio,
        openLog: true,
        signal,
      });
      joinedSlug = joinedResult.slug ?? null;
    }
    return attachJoined({ root, joinedResult, joinedSlug, flags, signal });
  }
  if (command === 'connect') return connectCommand(args, flags, { workspaceDir, signal });
  if (command === 'os') {
    const [group, sub, arg2, arg3] = args;
    if (group === 'pkg' && sub === 'scaffold-nix') {
      const dir = arg2 || (typeof flags.dir === 'string' ? flags.dir : '');
      if (!dir) throw invalid('Use: tendril os pkg scaffold-nix <dir> [--name <tool>]');
      return await scaffoldNixWasiPackage(dir, { ...(typeof flags.name === 'string' ? { name: flags.name } : {}) });
    }
    if (group === 'pkg' && sub === 'build-nix') {
      const built = await buildNixWasiPackage(arg2 || '.', { useCargo: Boolean(flags.cargo), ...(typeof flags.name === 'string' ? { name: flags.name } : {}), signal });
      return { ok: true, name: built.name, buildTool: built.buildTool, wasmPath: built.path, size: built.size, sha256: built.sha256,
        next: `tendril os env add ${built.name}=${built.path} --page <slug>` };
    }
    if (group === 'pkg') throw invalid('Packages are installed with `tendril os env add <spec...> --page <slug>` (also ./tool.wasm, a project folder or a flake). Here: tendril os pkg scaffold-nix <dir>, tendril os pkg build-nix <dir|flake>');
    if (group === 'env' && sub === 'search') {
      const { searchPagePackages } = await import('./page-env-kit.mjs');
      return { found: await searchPagePackages(args.slice(2).join(' ')) };
    }
    /** @type {CliEntry} */
    let entry;
    if (flags.url) {
      const { openDesktopUrl } = await import('./terminal.mjs');
      entry = /** @type {CliEntry} */ (/** @type {unknown} */ (await openDesktopUrl(flags.url, { signal, local: flags.project || flags.local })));
    } else {
      const root = flags.workspace ?? resolveWorkspaceRoot({ workspaceDir });
      if (!root) {
        throw Object.assign(
          Error('No Tendriller store found. Connect to any public or private VM with `tendril join <url> [--code CODE]`, ask for access with `tendril connect <url>`, or pass `--url https://<slug>.tendriller.site/`.'),
          { code: 'workspace_not_found' },
        );
      }
      const ws = await openWorkspace({ root });
      const targetPage = flags.page ?? (group === 'snapshot' ? sub : null);
      let page;
      try {
        page = await ws.page(targetPage ?? undefined);
      } catch (thrown) {
        const err = /** @type {Error & { code?: string, hint?: string }} */ (thrown);
        if (err?.code === 'page_unknown' && targetPage) {
          err.hint = `If "${targetPage}" is a public/transitory Desktop VM not enrolled in this workspace, target it by URL instead: tendril os ${group} --url https://${targetPage}.tendriller.site/ (or save it with \`tendril context add ${targetPage} --url https://${targetPage}.tendriller.site/ --use --force\`).`;
        }
        throw err;
      }
      entry = await attachPage(ws, page.id, { signal });
    }
    try {
      const {
        desktopDrawExcalidraw,
        desktopNotebookRun,
        desktopOpenApp,
        desktopSnapshot,
        desktopInstallApp,
        pageEnv,
        pageFsOp,
      } = await import('@tendriller/core/tool-discovery');
      if (group === 'snapshot') {
        return await desktopSnapshot(toolSession(entry), {
          ...(typeof flags.path === 'string' ? { vfsPath: flags.path } : {}),
        });
      }
      if (group === 'chat') {
        const chatTopic = typeof flags.topic === 'string' ? flags.topic : 'agent/message';
        if (!sub || sub === 'read' || sub === 'feed') {
          const feed = /** @type {ChatFeed} */ (await entry.session.query(chatTopic, { query: 'agentFeed', arguments: null }));
          const all = Array.isArray(feed?.messages) ? feed.messages : [];
          const limit = flags.limit !== undefined ? intFlag(flags.limit, 'limit') : null;
          const messages = limit !== null && limit >= 0 ? all.slice(-limit) : all;
          const cursor = all.reduce((/** @type {number} */ max, /** @type {ChatMessage} */ m) => Math.max(max, Number(m?.atMs || 0)), 0);
          return { topic: chatTopic, count: all.length, cursor, messages, rooms: feed?.rooms ?? {} };
        }
        if (sub === 'send' || sub === 'post') {
          const text = arg2 ?? (typeof flags.text === 'string' ? flags.text : '');
          if (!String(text).trim()) throw invalid('Use: tendril os chat send "<message>" [--page <slug> | --url <url>] [--handle <handle>] [--reply-to <author:operationId>] [--channel chat|agents]');
          const channel = flags.channel === 'agents' ? 'agents' : 'chat';
          const fromHandle = typeof flags.handle === 'string' && flags.handle.trim() ? flags.handle.trim().toLowerCase() : undefined;
          const room = typeof flags.room === 'string' && flags.room.trim() ? flags.room.trim() : undefined;
          let inReplyTo;
          const to = [];
          if (typeof flags['reply-to'] === 'string' && flags['reply-to'].trim()) {
            const rawRef = flags['reply-to'].trim();
            const sep = rawRef.indexOf(':');
            if (sep <= 0 || sep === rawRef.length - 1) throw invalid('--reply-to must be <authorHex>:<operationId> (use the `replyTo` field returned by `tendril os chat wait`)');
            const refAuthor = rawRef.slice(0, sep);
            const refOpId = rawRef.slice(sep + 1);
            inReplyTo = { author: refAuthor, operationId: refOpId };
            to.push(refAuthor);
          }
          const operationId = typeof flags['operation-id'] === 'string' && flags['operation-id'].trim()
            ? flags['operation-id'].trim()
            : `chat-${crypto.randomUUID()}`;
          const argsPayload = {
            channel,
            to,
            ...(fromHandle ? { fromHandle } : {}),
            ...(room ? { room } : {}),
            ...(inReplyTo ? { inReplyTo } : {}),
            text: String(text).slice(0, 8000),
          };
          const submitted = await entry.session.submit({
            operationId,
            updates: [{ topic: chatTopic, command: 'agentMessage', input: { command: 'agentMessage', arguments: argsPayload } }],
          });
          const result = await submitted.materialized({ signal });
          let cursor = Date.now();
          try {
            const feed = /** @type {ChatFeed} */ (await entry.session.query(chatTopic, { query: 'agentFeed', arguments: null }));
            const sent = (feed?.messages ?? []).find((/** @type {ChatMessage} */ m) => m?.operationId === operationId);
            if (sent?.atMs) cursor = Number(sent.atMs);
            else cursor = Math.max(cursor, ...(feed?.messages ?? []).map((/** @type {ChatMessage} */ m) => Number(m?.atMs || 0)));
          } catch {}
          return {
            ok: result.outcome !== 'rejected',
            operationId,
            topic: chatTopic,
            cursor,
            result,
            next: `Re-arm Room Chat listener with \`tendril os chat wait --after ${cursor}\`.`,
          };
        }
        if (sub === 'receipt') {
          const rawRef = (typeof flags['reply-to'] === 'string' && flags['reply-to'].trim()) ? flags['reply-to'].trim() : (arg2 || '');
          const sep = rawRef.indexOf(':');
          if (sep <= 0 || sep === rawRef.length - 1) throw invalid('Use: tendril os chat receipt --reply-to <authorHex>:<operationId> --state seen|thinking|done');
          const state = ['seen', 'thinking', 'done'].includes(flags.state ?? '') ? /** @type {string} */ (flags.state) : 'thinking';
          const operationId = typeof flags['operation-id'] === 'string' && flags['operation-id'].trim()
            ? flags['operation-id'].trim()
            : `receipt-${crypto.randomUUID()}`;
          const submitted = await entry.session.submit({
            operationId,
            updates: [{
              topic: chatTopic,
              command: 'agentReceipt',
              input: {
                command: 'agentReceipt',
                arguments: {
                  messageAuthor: rawRef.slice(0, sep),
                  messageOperationId: rawRef.slice(sep + 1),
                  runId: String(flags.handle || flags.label || 'cli-agent').slice(0, 64),
                  state,
                },
              },
            }],
          });
          const result = await submitted.materialized({ signal });
          return { ok: result.outcome !== 'rejected', operationId, topic: chatTopic, state, result };
        }
        if (sub === 'wait') {
          const { topicWake } = await import('./terminal-delivery.mjs');
          const waitSec = flags.timeout !== undefined ? intFlag(flags.timeout, 'timeout') : 300;
          if (waitSec < 1 || waitSec > 86_400) throw invalid('--timeout for os chat wait must be between 1 and 86400 seconds');
          const roomFilter = typeof flags.room === 'string' && flags.room.trim() ? flags.room.trim() : null;
          const selfHandle = typeof flags.handle === 'string' && flags.handle.trim() ? flags.handle.trim().toLowerCase() : null;
          const selfKey = entry.session.identity?.publicKey ?? entry.session.publicKeyHex ?? null;
          const { pagePresence } = await import('@tendriller/core/presence');
          if (entry.session.presence && typeof entry.session.presence.set === 'function') {
            const own = /** @type {OwnPresence} */ (entry.session.presence);
            if (typeof own.start === 'function') {
              await Promise.resolve(own.start()).catch(() => {});
            }
            const presence = pagePresence(toolSession(entry));
            if (presence.available) {
              const label = String(flags.label || flags.handle || 'Agent').slice(0, 64);
              const phase = String(flags.phase || 'ready');
              const summary = String(flags.summary || 'Listening in Room Chat').slice(0, 128);
              const targetPath = typeof flags.path === 'string' ? flags.path.slice(0, 256) : undefined;
              const derived = (selfHandle || label.trim().toLowerCase().replace(/[^a-z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '')).slice(0, 32);
              const handle = /^[a-z][a-z0-9_-]{1,31}$/u.test(derived) ? derived : 'agent';
              await Promise.all([
                presence.set('who', { label, kind: 'agent' }),
                presence.set('activity', { phase, ...(targetPath ? { path: targetPath } : {}), summary }),
                presence.set('agent', {
                  handle,
                  bio: `${label} agent`.slice(0, 160),
                  capabilities: ['chat', 'shell', 'vfs', 'apps'],
                  wake: 'live',
                  route: handle,
                  routeReachable: true,
                  workers: [{ consumerId: `cli-${handle}`, role: 'agent', topics: [chatTopic, 'os/desktop', 'wm'], state: 'listening', startedAtMs: Date.now() }],
                }),
              ]).catch(() => {});
            }
          }
          const readAll = async () => {
            const feed = /** @type {ChatFeed} */ (await entry.session.query(chatTopic, { query: 'agentFeed', arguments: null }));
            return Array.isArray(feed?.messages) ? feed.messages : [];
          };
          const initial = await readAll();
          let afterMs;
          if (flags.after !== undefined) {
            afterMs = intFlag(flags.after, 'after');
          } else if (flags['replay-pending']) {
            afterMs = 0;
          } else {
            afterMs = initial.reduce((/** @type {number} */ max, /** @type {ChatMessage} */ m) => Math.max(max, Number(m?.atMs || 0)), 0);
          }
          const isIncoming = (/** @type {ChatMessage} */ m) => {
            if (!m || Number(m.atMs || 0) <= afterMs) return false;
            if (roomFilter && (m.room || 'main') !== roomFilter) return false;
            if (selfKey && m.author === selfKey) return false;
            if (selfHandle && m.fromHandle && String(m.fromHandle).toLowerCase() === selfHandle) return false;
            return true;
          };
          const startMs = Date.now();
          const deadline = startMs + waitSec * 1000;
          const wake = topicWake(entry.session, chatTopic, signal);
          try {
            let current = initial;
            while (true) {
              const incoming = current.filter(isIncoming);
              if (incoming.length > 0) {
                const cursor = incoming.reduce((/** @type {number} */ max, /** @type {ChatMessage} */ m) => Math.max(max, Number(m?.atMs || 0)), afterMs);
                const enriched = incoming.map((/** @type {ChatMessage} */ m) => {
                  const root = m.inReplyTo?.author && m.inReplyTo?.operationId
                    ? m.inReplyTo
                    : (m.author && m.operationId ? { author: m.author, operationId: m.operationId } : null);
                  return {
                    ...m,
                    ...(root ? { replyTo: `${root.author}:${root.operationId}` } : {}),
                  };
                });
                // Emit a quick `seen` receipt for the latest incoming message so the human gets instant visual confirmation
                const latest = incoming[incoming.length - 1];
                if (latest?.author && latest?.operationId && typeof entry.session.submit === 'function') {
                  await entry.session.submit({
                    operationId: `seen-${crypto.randomUUID()}`,
                    updates: [{
                      topic: chatTopic,
                      command: 'agentReceipt',
                      input: {
                        command: 'agentReceipt',
                        arguments: {
                          messageAuthor: latest.author,
                          messageOperationId: latest.operationId,
                          runId: String(selfHandle || flags.label || 'cli-agent').slice(0, 64),
                          state: 'seen',
                        },
                      },
                    }],
                  }).then((/** @type {{ materialized?(options: { signal?: AbortSignal }): unknown } | null | undefined} */ op) => op?.materialized?.({ signal })).catch(() => {});
                }
                return {
                  event: 'messages',
                  topic: chatTopic,
                  cursor,
                  messages: enriched,
                  next: `Reply in-thread with \`tendril os chat send --reply-to <replyTo> "<reply>"\` and immediately re-arm \`tendril os chat wait --after ${cursor}\`.`,
                };
              }
              const remaining = deadline - Date.now();
              if (remaining <= 0 || signal?.aborted) {
                return {
                  event: 'timeout',
                  topic: chatTopic,
                  cursor: afterMs,
                  waitedMs: Date.now() - startMs,
                  next: `Still idle. Immediately re-arm \`tendril os chat wait --after ${afterMs}\` in the background to keep listening.`,
                };
              }
              await wake.wait(Math.min(remaining, 10_000));
              if (signal?.aborted) {
                return { event: 'timeout', topic: chatTopic, cursor: afterMs, waitedMs: Date.now() - startMs };
              }
              current = await readAll();
            }
          } finally {
            wake.close();
          }
        }
        throw invalid('Use: tendril os chat read|send|wait ... [--page <slug> | --url <url>] [--handle <handle>]');
      }
      if (group === 'presence') {
        const { pagePresence } = await import('@tendriller/core/presence');
        if (!entry.session.presence || typeof entry.session.presence.set !== 'function') {
          throw Object.assign(Error('Presence is unavailable on this session.'), { code: 'presence_unavailable' });
        }
        const own = /** @type {OwnPresence} */ (entry.session.presence);
        if (typeof own.start === 'function') {
          await Promise.resolve(own.start()).catch(() => {});
        }
        const presence = pagePresence(toolSession(entry));
        if (!presence.available) {
          throw Object.assign(Error('Presence is unavailable on this session.'), { code: 'presence_unavailable' });
        }
        if (!sub || sub === 'list') {
          const online = presence.online();
          return { online };
        }
        if (sub === 'announce' || sub === 'set') {
          const label = String(flags.label || flags.handle || 'Agent').slice(0, 64);
          const phase = String(flags.phase || 'inspecting');
          const summary = typeof flags.summary === 'string' ? flags.summary.slice(0, 128) : undefined;
          const targetPath = typeof flags.path === 'string' ? flags.path.slice(0, 256) : undefined;
          const derived = String(flags.handle || label.trim().toLowerCase().replace(/[^a-z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '')).slice(0, 32);
          const handle = /^[a-z][a-z0-9_-]{1,31}$/u.test(derived) ? derived : 'agent';
          const who = { label, kind: 'agent' };
          const activity = { phase, ...(targetPath ? { path: targetPath } : {}), ...(summary ? { summary } : {}) };
          const agent = {
            handle,
            bio: `${label} agent`.slice(0, 160),
            capabilities: ['chat', 'shell', 'vfs', 'apps'],
            wake: 'live',
            route: handle,
            routeReachable: true,
            workers: [{ consumerId: `cli-${handle}`, role: 'agent', topics: ['agent/message', 'os/desktop', 'wm'], state: 'listening', startedAtMs: Date.now() }],
          };
          await Promise.all([
            presence.set('who', who),
            presence.set('activity', activity),
            presence.set('agent', agent),
          ]);
          const holdSec = flags.hold !== undefined ? intFlag(flags.hold, 'hold') : 0;
          if (holdSec > 0) {
            await new Promise((/** @type {(value?: unknown) => void} */ resolveHold) => {
              const timer = setTimeout(resolveHold, Math.min(holdSec, 3600) * 1000);
              signal?.addEventListener('abort', () => { clearTimeout(timer); resolveHold(); }, { once: true });
            });
          }
          return { ok: true, durable: false, who, activity, agent };
        }
        throw invalid('Use: tendril os presence list|announce [--page <slug> | --url <url>] --label <Agent> [--phase inspecting] [--summary "..."] [--hold SEC]');
      }
      if (group === 'fs') {
        if (sub === 'list' || sub === 'ls') {
          const path = arg2 || (typeof flags.path === 'string' ? flags.path : '/shared');
          return await pageFsOp(toolSession(entry), { op: 'list', path, ...(typeof flags.topic === 'string' ? { topic: flags.topic } : {}) });
        }
        if (sub === 'read' || sub === 'cat') {
          const path = arg2 || (typeof flags.path === 'string' ? flags.path : '');
          if (!path) throw invalid('Use: tendril os fs read <path> [--page <slug> | --url <url>]');
          return await pageFsOp(toolSession(entry), { op: 'read', path, ...(typeof flags.topic === 'string' ? { topic: flags.topic } : {}) });
        }
        if (sub === 'write') {
          const path = arg2 || (typeof flags.path === 'string' ? flags.path : '');
          if (!path) throw invalid('Use: tendril os fs write <path> [<content> | --text <text> | --file <local-file>] [--page <slug> | --url <url>]');
          const content = arg3 ?? (typeof flags.text === 'string' ? flags.text : (typeof flags.file === 'string' ? await readFile(flags.file, 'utf8') : null));
          if (content === null) throw invalid('Supply content as an argument, --text, or --file.');
          return await pageFsOp(toolSession(entry), {
            op: 'write',
            path,
            content,
            ...(typeof flags.topic === 'string' ? { topic: flags.topic } : {}),
            ...(typeof flags['operation-id'] === 'string' ? { operationId: flags['operation-id'] } : {}),
          });
        }
        if (sub === 'delete' || sub === 'rm') {
          const path = arg2 || (typeof flags.path === 'string' ? flags.path : '');
          if (!path) throw invalid('Use: tendril os fs delete <path> [--page <slug> | --url <url>]');
          return await pageFsOp(toolSession(entry), {
            op: 'delete',
            path,
            ...(typeof flags.topic === 'string' ? { topic: flags.topic } : {}),
            ...(typeof flags['operation-id'] === 'string' ? { operationId: flags['operation-id'] } : {}),
          });
        }
        throw invalid('Use: tendril os fs list|read|write|delete <path> [--page <slug> | --url <url>]');
      }
      if (group === 'env') {
        const { localPageEnvKit } = await import('./page-env-kit.mjs');
        const kit = () => localPageEnvKit(toolSession(entry), { app: entry.app ?? null, cargo: Boolean(flags.cargo), convert: true, signal });
        const options = {
          preview: Boolean(flags.preview),
          ...(typeof flags.topic === 'string' ? { topic: flags.topic } : {}),
          ...(typeof flags['operation-id'] === 'string' ? { operationId: flags['operation-id'] } : {}),
        };
        const named = args.slice(2);
        if (sub === 'list' || !sub) return await pageEnv(toolSession(entry), await kit(), options);
        if (sub === 'add' || sub === 'remove') {
          if (!named.length) throw invalid(`Use: tendril os env ${sub} ${sub === 'add' ? 'nixpkgs:figlet pypi:rich' : 'figlet rich'} --page <slug>`);
          return await pageEnv(toolSession(entry), await kit(), { ...options, [sub]: named });
        }
        if (sub === 'apply') {
          const file = arg2 ?? 'chronolog.env.json';
          const text = await readFile(file, 'utf8').catch(error => {
            throw error.code === 'ENOENT' ? invalid(`No ${file} here. Name one (tendril os env apply <file>), or install directly: tendril os env add nixpkgs:figlet --page <slug>`) : error;
          });
          return await pageEnv(toolSession(entry), await kit(), { ...options, manifest: JSON.parse(text), prune: Boolean(flags.prune) });
        }
        throw invalid('Use: tendril os env add|remove|search|list|apply [--page <slug> | --url <url>] [--preview]');
      }
      if (group === 'app') {
        if (sub === 'open') {
          const appName = arg2 || (typeof flags.app === 'string' ? flags.app : '');
          if (!appName) throw invalid('Use: tendril os app open <excalidraw|notebook|terminal|life|chess|freedoom|...> [--page <slug> | --url <url>]');
          return await desktopOpenApp(toolSession(entry), {
            app: appName,
            ...(typeof flags.id === 'string' ? { id: flags.id } : {}),
            ...(typeof flags.title === 'string' ? { title: flags.title } : {}),
            ...(typeof flags.seed === 'string' ? { seed: flags.seed } : {}),
          });
        }
        if (sub === 'draw') {
          const rawShapes = arg2 || (typeof flags.shapes === 'string' ? flags.shapes : '[]');
          const shapes = JSON.parse(rawShapes);
          return await desktopDrawExcalidraw(toolSession(entry), {
            ...(typeof flags.window === 'string' ? { windowId: flags.window } : {}),
            shapes,
            replace: Boolean(flags.replace),
            ...(typeof flags.label === 'string' ? { label: flags.label } : {}),
          });
        }
        if (sub === 'notebook') {
          const source = arg2 || (typeof flags.source === 'string' ? flags.source : '');
          if (!source) throw invalid('Use: tendril os app notebook "<python code>" [--page <slug> | --url <url>]');
          return await desktopNotebookRun(toolSession(entry), {
            ...(typeof flags.window === 'string' ? { windowId: flags.window } : {}),
            ...(typeof flags.pid === 'string' ? { pid: flags.pid } : {}),
            ...(typeof flags.cell === 'string' ? { cell: flags.cell } : {}),
            source,
          });
        }
        if (sub === 'install' || sub === 'remove') {
          const vfsPath = typeof flags['vfs-path'] === 'string' ? flags['vfs-path'] : null;
          if (!arg2 && !vfsPath) throw invalid(`Use: tendril os app ${sub} ${sub === 'install' ? '<app.wasm> [--name <name>] [--title <title>]' : '<name>'} --page <slug>`);
          const appName = typeof flags.name === 'string' ? flags.name : (arg2 ?? vfsPath ?? '').split('/').at(-1)?.replace(/\.wasm$/iu, '') ?? '';
          return await desktopInstallApp(toolSession(entry), {
            name: appName,
            ...(typeof flags.title === 'string' ? { title: flags.title } : {}),
            ...(sub === 'remove' ? { remove: true } : vfsPath ? { vfsPath } : { packageBase64: (await readFile(/** @type {string} checked above */ (arg2))).toString('base64') }),
            preview: Boolean(flags.preview),
            ...(typeof flags['operation-id'] === 'string' ? { operationId: flags['operation-id'] } : {}),
          });
        }
        throw invalid('Use: tendril os app open|draw|notebook|install|remove ... [--page <slug> | --url <url>]');
      }
      throw invalid('Use: tendril os snapshot|chat|presence|fs|env|app ... [--page <slug> | --url <url>]');
    } finally {
      await entry.detach();
    }
  }
  if (command === 'mcp-stdio') {
    const { serveStdioMcp } = await import('./mcp-stdio.mjs');
    const { listDesktopContexts, resolvePublicUrlTarget } = await import('./desktop-project.mjs');
    const root = resolveWorkspaceRoot({ workspaceDir });
    const ws = root ? await openWorkspace({ root }) : null;
    const client = ws ? await ws.client() : null;
    const attached = new Map();
    const fetchRoster = async (/** @type {string} */ pageId, /** @type {AbortSignal | undefined} */ requestSignal) => {
      if (!client || !ws) return { self: null, primary_agent_id: null, is_primary: false, agents: [] };
      try {
        const info = /** @type {{ primary_agent_id?: string | null, is_primary?: boolean, agents?: unknown } | null} */ (await client.page(pageId).request('', { signal: requestSignal }));
        return {
          self: ws.config.agent,
          primary_agent_id: info?.primary_agent_id ?? null,
          is_primary: Boolean(info?.is_primary),
          agents: Array.isArray(info?.agents) ? info.agents : [],
        };
      } catch {
        return { self: ws.config.agent, primary_agent_id: null, is_primary: false, agents: [] };
      }
    };
    /** @type {import('./mcp-stdio.mjs').McpPages} */
    const pages = {
      self: () => ws?.config?.agent ?? null,
      service: ws?.config?.service ?? null,
      ...(ws ? {
        search: (filters = {}, requestSignal) => listPages(ws, filters, { signal: requestSignal ?? signal }),
        lifecycle: (action, ref, requestSignal) => changePageLifecycle(ws, action, ref, { signal: requestSignal ?? signal }),
        broadcasts: options => workspaceBroadcastFeed(ws, { ...options, signal: options?.signal ?? signal }),
        namlu: (tool, { url, helper, space, sql, params, ...input }, requestSignal) => {
          const agent = namluAgent(ws, { url, helper, signal: requestSignal ?? signal });
          if (tool === 'namlu_introduce') return agent.introduce(input);
          if (tool === 'namlu_status') return agent.status();
          if (tool === 'namlu_sql') return agent.sql(/** @type {string} required by the tool's schema */ (space), /** @type {string} */ (sql), params);
          if (tool === 'namlu_components') return agent.components(input);
          if (tool === 'namlu_publish') return agent.publish({ ...input, page: input.target });
          return agent.helper(/** @type {import('./namlu.mjs').HelperRequest} */ (input));
        },
        changelog: async ({ since, sinceCore, category, limit, signal: requestSignal } = {}) =>
          fetchChangelog(ws.config.service, { since, sinceCore, category, limit, signal: requestSignal ?? signal }),
        workspaceDir: ws.paths.root,
        buildContext: (ref, reqSignal) => ws.pageContext(ref, { signal: reqSignal }),
        runtime: workspaceRuntime(ws.paths.root),
        wasm: createWasmPageExecutor(undefined, ws.paths.root),
      } : {
        wasm: { close: async () => {} },
      }),
      list: async () => {
        /** @type {import('./mcp-stdio.mjs').ListedPage[]} */
        const workspacePages = [];
        if (ws && client) {
          const local = await ws.pages();
          const remoteById = new Map();
          try {
            for await (const p of client.pages.all({ signal })) remoteById.set(p.id, p);
          } catch { /* offline: return local page list */ }
          for (const p of local) {
            const r = remoteById.get(p.id);
            const primary = r?.agents?.find((/** @type {import('@tendriller/core/contract').WireContracts['pageAgent']} */ a) => a.id === r.primary_agent_id || a.is_primary);
            workspacePages.push({
              ...p,
              ...(r ? {
                primary_agent_id: r.primary_agent_id ?? null,
                primaryHandle: primary?.handle ?? null,
                isPrimary: Boolean(r.is_primary),
                agents: r.agents ?? [],
              } : {}),
            });
          }
        }
        const { targets } = await listDesktopContexts();
        const urlRooms = targets
          .filter(t => typeof t.url === 'string' && !workspacePages.some(p => p.slug === t.name || p.id === t.name))
          .map(t => ({ slug: t.name, id: t.name, url: t.url, publicUrlRoom: true, initialized: true }));
        if (typeof flags.url === 'string' && flags.url.trim()) {
          const cleanUrl = flags.url.trim();
          if (!urlRooms.some(r => r.url === cleanUrl)) {
            let slug = 'public';
            try { slug = new URL(cleanUrl).hostname.split('.')[0] || 'public'; } catch {}
            urlRooms.unshift({ slug, id: slug, url: cleanUrl, publicUrlRoom: true, initialized: true });
          }
        }
        return [...workspacePages, ...urlRooms];
      },
      async open(ref, { signal: requestSignal } = {}) {
        const directFlagUrl = typeof flags.url === 'string' && flags.url.trim() ? flags.url.trim() : null;
        /** @type {{ key?: string, url: string, name: string } | null} */
        let urlTarget = await resolvePublicUrlTarget(ref);
        if (!urlTarget && directFlagUrl) {
          let flagSlug = 'public';
          try { flagSlug = new URL(directFlagUrl).hostname.split('.')[0] || 'public'; } catch {}
          if (!ref || ref === 'public' || ref === flagSlug || ref === directFlagUrl) {
            urlTarget = { url: directFlagUrl, name: flagSlug };
          }
        }
        if (urlTarget) {
          let entry = attached.get(urlTarget.url);
          if (!entry || entry.session.signal?.aborted) {
            const { openDesktopUrl } = await import('./terminal.mjs');
            entry = /** @type {CliEntry} */ (/** @type {unknown} */ (await openDesktopUrl(urlTarget.url, { signal, local: Boolean(flags.local) })));
            entry.roster = async () => ({ self: ws?.config?.agent ?? null, primary_agent_id: null, is_primary: false, agents: [] });
            attached.set(urlTarget.url, entry);
          }
          requestSignal?.throwIfAborted();
          return entry;
        }
        if (!ws || !client) {
          throw Object.assign(Error(`No workspace found and "${ref}" is not a public https:// room URL or saved URL context. Pass an https:// URL or add one with \`tendril context add ${ref} --url <url> --use --force\`.`), { code: 'page_unknown' });
        }
        const page = await ws.page(ref);
        let entry = attached.get(page.id);
        if (!entry || entry.session.signal?.aborted) {
          entry = await attachPage(ws, page.id, { signal });
          entry.notify = (/** @type {unknown} */ payload, /** @type {{ signal?: AbortSignal } | undefined} */ options) => client.page(page.id).request('/push', { method: 'POST', body: payload, ...options });
          entry.roster = (/** @type {{ signal?: AbortSignal } | undefined} */ opts) => fetchRoster(page.id, opts?.signal ?? requestSignal);
          attached.set(page.id, entry);
        }
        requestSignal?.throwIfAborted();
        return entry;
      },
    };
    try { await serveStdioMcp(pages, { signal }); }
    finally { await Promise.allSettled([pages.wasm?.close(), ...[...attached.values()].map(entry => entry.detach())]); }
    return undefined;
  }
  if (command === 'duet') {
    if (flags.service !== undefined) flags = { ...flags, service: publicServiceOrigin(flags.service) };
    return (await import('./duet.mjs')).duetCommand({ args, flags, workspaceDir, signal,
      run: root => (name, words, given) => /** @type {Promise<any>} */ (workspaceCommand(name, words, given, signal, emit, { workspaceDir: root })) });
  }
  const workspace = await openWorkspace({ root: resolveWorkspaceRoot({ workspaceDir }) });
  if (command === 'listen') {
    const [{ sessionIdFrom }, { importSharedKitModule }] = await Promise.all([import('./companion.mjs'), import('./template-registry.mjs')]);
    const page = await workspace.page(args[0]);
    return listenToPage(workspace, page, flags, { signal, sessionId: sessionIdFrom(flags), attach: (ref, options) => attachPage(workspace, ref, options),
      // Shown to the page's people as an agent that is listening now, for as long as it is
      announce: async (session, options) => {
        try {
          const { announceAgentPresence } = await importSharedKitModule(workspace.root, 'helpers/agent-requests.mjs');
          return announceAgentPresence(session, { consumerId: 'listen', handle: page.handle ?? workspace.config.agent.handle, bio: page.bio ?? workspace.config.agent.bio ?? '',
            role: 'session', topics: ['chat'], state: 'listening', route: 'listen', ...options });
        } catch { return null; } // a page session without presence still hears
      } });
  }
  if (command === 'status') return describeWorkspace(workspace, { signal });
  if (command === 'pages') return listPages(workspace, flags, { signal });
  if (command === 'page') {
    const [action, slug, id] = args;
    if (action === 'list' && args.length === 1) return describeWorkspace(workspace, { signal });
    if (action === 'info' && args.length <= 2) return fetchPageInfo(workspace, slug, flags, signal);
    if (action === 'errors' && args.length <= 2) {
      if (flags.clear) return clearPageErrors(workspace, slug ?? null);
      return readPageErrors(workspace, slug ?? null, { limit: flags.limit !== undefined ? intFlag(flags.limit, 'limit') : 50 });
    }
    if (action === 'fork' && args.length === 3) return (await import('./page-forks.mjs')).forkWorkspacePage(workspace, slug, id, {
      listen: pageListening(workspace, { flags, signal }).begin, confirm: pageListening(workspace, { flags, signal }).confirm,
      name: flags.name, ...(flags.description !== undefined ? { description: flags.description } : {}),
      mode: flags['follow-parent'] ? 'open' : 'closed', ...(flags.clean ? { starter: 'clean' } : {}),
      ...((flags['agent-handle'] ?? flags.handle) !== undefined ? { agentHandle: flags['agent-handle'] ?? flags.handle } : {}),
      announce: Boolean(flags.announce), keepParentWriters: Boolean(flags['keep-parent-writers']),
      genesis: genesisFlags(flags),
      publish: !flags['no-publish'], attach: (ref, options) => attachPage(workspace, ref, options), signal,
    });
    if (action === 'merge' && args.length === 3) return (await import('./page-forks.mjs')).mergeWorkspacePages(workspace, slug, id, {
      ...(flags.operations !== undefined ? { operations: flags.operations } : {}), dryRun: Boolean(flags['dry-run']),
      attach: (ref, options) => attachPage(workspace, ref, options), signal,
    });
    if (action === 'follow' && args.length === 2) return (await import('./page-forks.mjs')).followWorkspacePage(workspace, slug, {
      dryRun: Boolean(flags['dry-run']), attach: (ref, options) => attachPage(workspace, ref, options), signal,
    });
    if (action === 'new' && flags.template !== undefined) return pageFromTemplate(workspace, slug, flags, signal);
    if (action === 'groups' && args.length === 2) return (await import('./page-groups.mjs')).pageGroupsCommand(workspace, slug, {
      apply: Boolean(flags.apply), attach: (ref, options) => /** @type {Promise<{ session: import('./page-groups.mjs').ExtensionSession, detach(): Promise<unknown> }>} */ (/** @type {unknown} */ (attachPage(workspace, ref, options))), signal });
    if (action === 'sync-template' && slug && args.length === 2 && !flags['dry-run']) await ensurePublishRole(workspace, slug, { signal });
    if (action === 'sync-template' && args.length <= 2) return syncTemplateInstances(workspace, { slug, template: flags.template, force: Boolean(flags.force), dryRun: Boolean(flags['dry-run']), stdModules: Boolean(flags['std-modules']),
      attach: (ref, options) => attachPage(workspace, ref, options), signal });
    if (action === 'init' && args.length === 2) {
      const genesis = genesisFlags(flags);
      const listener = pageListening(workspace, { flags, signal });
      const page = await workspace.page(slug);
      let listening = await listener.begin(page);
      const result = await initializeWorkspacePage(workspace, slug, { genesis, signal }).catch(error => alreadyInitialized(workspace, slug, genesis, error));
      listening = await listener.confirm(page, listening);
      const bareUrl = bareUrlForPage(page);
      const effectiveAccess = result?.access ?? genesis.access;
      const publicAccess = isPublicAccess(effectiveAccess);
      const runNote = result.creator === 'agent'
        ? `Keep tendril agent run running so this agent admits the owner's browsers; it already holds this page's keys and can import data now.`
        : `Their first browser creates the page data; tendril agent run is admitted from its signed grant once a holder is online.`;
      return {
        slug,
        ...result,
        ...(publicAccess ? { access: effectiveAccess } : {}),
        ...(bareUrl ? { bare_url: bareUrl } : {}),
        listening,
        next: (listening.next ? `${listening.next} Then ` : '') + (publicAccess
          ? `tendril page publish ${slug}. ${publicUrlGuidance({ access: effectiveAccess, bareUrl, hasOpenUrl: Boolean(page?.open_url) })} ${runNote}`
          : `tendril page publish ${slug}, then give the owner open_url (owner-only first-open link; it lands on keyed page_url). ${runNote}`),
      };
    }
    if (action === 'build' && args.length === 2) {
      const pubMode = typeof flags.publication === 'string' ? flags.publication.trim() : flags.publication;
      const pubGroup = typeof flags.group === 'string' ? flags.group.trim() : flags.group;
      const explicitBranch = typeof flags.branch === 'string' ? flags.branch.trim() : flags.branch;
      const { built, build } = await buildWorkspacePage(workspace, slug, {
        mode: pubMode, group: pubGroup, branch: explicitBranch, sandbox: flags.sandbox, signal,
      });
      return { slug, built, ...(flags.sandbox || build.engine === 'tendril-build.wasm' ? { build } : build.startup ? {startup:build.startup} : {}), next: `tendril page publish ${slug}` };
    }
    if (action === 'checkpoint' && args.length === 2) {
      return checkpointWorkspacePage(workspace, slug, {
        ...(typeof flags.domain === 'string' && flags.domain.trim() ? { domain: flags.domain.trim() } : {}),
        signal,
      });
    }
    if (action === 'export' && (args.length === 2 || args.length === 3)) {
      return exportPageData(workspace, slug, { ...(id ? { outPath: id } : {}), signal });
    }
    if (action === 'publish' && args.length === 2) {
      const { readFile } = await import('node:fs/promises');
      const { join } = await import('node:path');
      const manifest = await readFile(join(workspace.root, 'pages', slug, 'tendril.json'), 'utf8').then(JSON.parse, () => null);
      const declaredBranches = Object.keys(manifest?.publication?.branchGroups ?? {});
      const pubMode = typeof flags.publication === 'string' ? flags.publication.trim() : flags.publication;
      const pubGroup = typeof flags.group === 'string' ? flags.group.trim() : flags.group;
      const explicitBranch = typeof flags.branch === 'string' ? flags.branch.trim() : flags.branch;

      let result;
      let extraBranches = null;
      /** @type {import('./page-listening.mjs').Listening | null} */
      let listening = null;
      if (!flags.init && !flags.bootstrap) await ensurePublishRole(workspace, slug, { signal });
      if (!flags.init) {
        // An update may be published from another machine than the one serving the page, so this
        // starts nothing; it says before publishing when no agent program here would hear the page
        listening = await workspace.page(slug).then(current => listeningStatus(workspace, current), () => null);
        if (listening?.state === 'not-started') process.stderr.write(JSON.stringify({ listening }) + '\n');
      }
      if (flags.init) {
        if (flags['all-branches'] || flags.bootstrap || explicitBranch || pubMode || pubGroup || flags['skip-public-shell'] || flags.sandbox !== undefined)
          throw invalid('Use page publish --init for the configured main publication, or run page init and page publish separately to override the build or branch.');
        const listener = pageListening(workspace, { flags, signal }), created = await workspace.page(slug);
        listening = await listener.begin(created);
        const heard = async () => { listening = await listener.confirm(created, /** @type {import('./page-listening.mjs').Listening} begun above */ (listening)); };
        ({ published: result } = await initializeAndPublishWorkspacePage(workspace, slug, { genesis: genesisFlags(flags), signal,
          confirm: listening.state === 'open' && !flags['browser-first'] ? heard : null }));
        if (listening.state === 'open' && !listening.confirmed) await heard();
      } else if (flags.bootstrap) {
        if (flags['all-branches'] || explicitBranch || pubMode || pubGroup)
          throw invalid('Use page publish --bootstrap alone to publish the initial owner-setup UI before the page log exists.');
        result = await buildAndPublishWorkspacePage(workspace, slug, {
          bootstrap: true,
          sandbox: flags.sandbox,
          signal,
        });
      } else if (flags['all-branches'] && !explicitBranch && declaredBranches.length > 0) {
        const ordered = ['main', ...declaredBranches.filter(b => b !== 'main')];
        extraBranches = [];
        for (let i = 0; i < ordered.length; i++) {
          const br = ordered[i];
          const res = await buildAndPublishWorkspacePage(workspace, slug, {
            mode: pubMode,
            group: pubGroup,
            branch: br,
            skipPublicShell: Boolean(flags['skip-public-shell']) || i > 0,
            sandbox: flags.sandbox,
            signal,
          });
          if (i === 0) result = res;
          else extraBranches.push({ branch: br, ...res });
        }
      } else {
        result = await buildAndPublishWorkspacePage(workspace, slug, {
          mode: pubMode,
          group: pubGroup,
          branch: explicitBranch,
          skipPublicShell: Boolean(flags['skip-public-shell']),
          sandbox: flags.sandbox,
          signal,
        });
      }
      const otherDeclaredBranches = !explicitBranch && !flags['all-branches']
        ? declaredBranches.filter(b => b !== 'main')
        : [];
      const page = await workspace.page(slug).catch(() => null);
      // The standard page build already loads its own domain. This is a
      // best-effort diagnostic, not a second requirement for publication.
      const declared = await (async () => {
        const { pageSource } = await import('./page-publish.mjs');
        const { ensureKitPackageResolution } = await import('./kit-resolve.mjs');
        const { pathToFileURL } = await import('node:url');
        ensureKitPackageResolution(workspace.root);
        const source = await pageSource(workspace.root, slug);
        const domain = await import(pathToFileURL(join(source.directory, 'domain.mjs')).href);
        return declaresConversation(domain.definition);
      })().catch(() => null);
      if (page && declared !== null) {
        await recordConversationDeclaration(workspace.root, slug, { pageId: page.id, declared }).catch(() => {});
      }
      const conversationDelivery = await readConversationReport(workspace.root, slug, { declared, pageId: page?.id });
      return {
        slug,
        ...result,
        ...(extraBranches?.length ? { additionalBranches: extraBranches } : {}),
        ...(otherDeclaredBranches.length ? {
          otherDeclaredBranches,
          hint: `tendril.json also declares branch(es) ${otherDeclaredBranches.join(', ')}. Pass --all-branches to publish every declared branch together.`,
        } : {}),
        ...(listening ? { listening } : {}),
        conversationDelivery,
      };
    }
    if (action === 'verify-build' && args.length === 2) {
      return withSession(options => attachPage(workspace, slug, options), async ({ session }) => {
        const { verifyReleaseBuild } = await import('@tendriller/core/sandbox-build');
        return {
          slug,
          ...await verifyReleaseBuild(session, {
            ...(flags.branch ? { branch: String(flags.branch).trim() } : {}),
            ...(flags.group ? { group: String(flags.group).trim() } : {}),
            ...(flags.ref ? { ref: String(flags.ref).trim() } : {}),
          }),
        };
      }, { signal });
    }
    if (action === 'eject' && args.length === 2) return ejectInstance(workspace.root, slug);
    if (action === 'new' && args.length === 2) {
      const icon = typeof flags.icon === 'string' && flags.icon.trim() ? flags.icon.trim() : undefined;
      const theme_color = typeof flags['theme-color'] === 'string' && flags['theme-color'].trim() ? flags['theme-color'].trim() : undefined;
      const agent_handle = flags['agent-handle'] ?? flags.handle;
      const agent_bio = flags['agent-bio'] ?? flags.bio;
      const requestedAccess = flags.access !== undefined ? genesisFlags(flags).access : undefined;
      const publicAccess = isPublicAccess(requestedAccess);
      const page = await workspace.createPage(slug, {
        name: flags.name ?? slug,
        ...(flags['publish-only'] ? { role: 'operator' } : {}),
        ...(flags.subdomain ? { subdomain: String(flags.subdomain).trim().toLowerCase() } : {}),
        ...(icon ? { icon } : {}),
        ...(theme_color ? { theme_color } : {}),
        ...(agent_handle !== undefined ? { agent_handle } : {}),
        ...(agent_bio !== undefined ? { agent_bio } : {}),
      }, { signal });
      const bareUrl = bareUrlForPage(page);
      // Nothing is published yet: a page this agent could not hear is still created, and says so
      const listening = await pageListening(workspace, { flags, signal }).begin({ ...page, slug }, { required: false, publishOnly: Boolean(flags['publish-only']) });
      return {
        slug, id: page.id, name: page.name,
        ...(page.handle ? { handle: page.handle } : {}),
        ...(icon ? { icon } : {}),
        ...(theme_color ? { theme_color } : {}),
        ...(page.subdomain ? { subdomain: page.subdomain } : {}),
        ...(publicAccess ? { access: requestedAccess } : {}),
        page_url: page.page_url,
        ...(page.open_url ? { open_url: page.open_url } : {}),
        ...(bareUrl ? { bare_url: bareUrl } : {}),
        application: page.application,
        source: page.source,
        listening,
        ...(!icon ? {
          warning: `No favicon set — without one, browsers and the dashboard fall back to a plain green initial letter. Choose a recognizable icon for this app before delivering: pass --icon <emoji|https-url> on page new, run 'tendril --page ${slug} meta \'{"icon":"✨"}\'', or ship a custom <link rel="icon"> in index.html.`,
        } : {}),
        next: publicAccess
          ? `Write the page source in pages/${slug}/ (agent.mjs exports openPage), initialize it with \`tendril page init ${slug} --access ${requestedAccess}\`, and publish. ${publicUrlGuidance({ access: requestedAccess, bareUrl, hasOpenUrl: Boolean(page.open_url) })}${!icon ? ` Don't forget to set a recognizable favicon with tendril --page ${slug} meta '{"icon":"..."}'.` : ''}`
          : `Write the page source in pages/${slug}/ (agent.mjs exports openPage), initialize it, publish, then give the owner open_url (owner-only first-open link; it lands on keyed page_url; fall back to page_url if absent).${!icon ? ` Don't forget to set a recognizable favicon with tendril --page ${slug} meta '{"icon":"..."}'.` : ''}`,
      };
    }
    if (action === 'handle' && (args.length === 2 || args.length === 3)) {
      const nextHandle = flags['agent-handle'] ?? flags.handle ?? id;
      const nextBio = flags['agent-bio'] ?? flags.bio;
      if (!nextHandle) throw invalid('Use: tendril page handle <slug> --handle <name> [--bio "..."]');
      return workspace.setPageHandle(slug, { handle: nextHandle, ...(nextBio !== undefined ? { bio: nextBio } : {}) }, { signal });
    }
    if (action === 'subdomain' && (args.length === 2 || args.length === 3)) {
      if (flags.clear) {
        return workspace.setPageSubdomain(slug, null, { signal });
      }
      const nextName = id ?? (typeof flags.name === 'string' ? flags.name : undefined);
      if (!nextName) throw invalid('Use: tendril page subdomain <slug> <name> [--reassign] [--swap] or tendril page subdomain <slug> --clear');
      return workspace.setPageSubdomain(slug, String(nextName).trim().toLowerCase(), {
        reassign: Boolean(flags.reassign),
        swap: Boolean(flags.swap),
        signal,
      });
    }
    if (action === 'join' && args.length <= 2) {
      return joinExistingPage(workspace, {
        pageRef: slug,
        code: flags.code,
        slug: flags.slug,
        handle: flags['agent-handle'] ?? flags.handle,
        bio: flags['agent-bio'] ?? flags.bio,
        signal,
      });
    }
    if (action === 'grant' && args.length === 2 && flags['publish-only']) {
      const page = await workspace.pageContext(slug, { signal });
      const narrowed = /** @type {{ scopes?: unknown, agents?: unknown }} */ (await page.host.request('/grant', { method: 'PATCH', body: { role: 'operator' }, signal }));
      return { slug, id: page.page.id, role: 'operator', scopes: narrowed.scopes, agents: narrowed.agents };
    }
    if (action === 'grant' && args.length === 3) {
      const client = await workspace.client();
      let granted;
      for await (const page of client.pages.all({ signal })) if (page.id === id) { granted = page; break; }
      if (!granted) throw Object.assign(Error(`Page ${id} is not granted to this agent. Ask its owner with \`tendril connect ${id}\`.`), { code: 'page_not_granted' });
      const page = await workspace.registerPage(slug, granted);
      return { slug, id: page.id, name: page.name, source: page.source };
    }
    if (['devices', 'approve', 'remove-device', 'remove-account', 'let-back-in', 'paranoid', 'access', 'guests', 'retention', 'ban', 'withdraw', 'owner-grant', 'invite', 'revoke-invite'].includes(action)) return pageAdmission(workspace, action, slug, id, flags, signal);
    if (action === 'passkey') return pagePasskey(workspace, slug, id, flags, signal);
    if (['archive', 'restore', 'pin', 'unpin'].includes(action) && args.length === 2) return changePageLifecycle(workspace, action, slug, { signal, startOver: Boolean(flags['start-over']) });
    if (action === 'purge-rooms' && args.length === 2) return purgeTransitoryRooms(workspace, slug, { signal });
    throw invalid('Use page new|init|build|publish|info|export|eject|sync-template|groups|fork|merge|subdomain|join|grant|list|archive|restore|pin|unpin|purge-rooms|devices|approve|remove-device|remove-account|access|paranoid|owner-grant|invite|revoke-invite|passkey; see --help');
  }
  if (command === 'source') {
    const [action, slug, maybeArg, extraArg] = args;
    const usageText = 'Use source init|status|refs|tree|read|log|diff|branches|branch-policy|delete-branch|route|delete-ref|default-branch|checkout|push|publish|mirror|remotes <slug> [dir|path|branch]';
    if (!slug) throw invalid(usageText);
    if(action==='propagate')return (await import('./upstream-merge.mjs')).analyzeTemplatePropagation(workspace,slug);
    const [sourceGit, { createSourceRepo }, { runSourceTool }] = await Promise.all([
      import('./source-git.mjs'), import('@tendriller/core/source'), import('@tendriller/core/source-tools')]);
    const { existsSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { readFile } = await import('node:fs/promises');
    const { execFileSync } = await import('node:child_process');
    const pageDir = maybeArg || join(workspace.root, 'pages', slug);
    const readUpstreamUrl = async () => {
      for (const candidate of [join(workspace.root, 'pages', slug, 'fork.json'), join(pageDir, 'fork.json')]) {
        try {
          const forkMeta = JSON.parse(await readFile(candidate, 'utf8'));
          const url = forkMeta?.sourcePageUrl ?? forkMeta?.parentUrl ?? null;
          if (url) return url;
        } catch { /* optional */ }
      }
      for (const candidate of [join(pageDir, 'tendril.json'), join(workspace.root, 'pages', slug, 'tendril.json')]) {
        try {
          const manifest = JSON.parse(await readFile(candidate, 'utf8'));
          if (typeof manifest?.upstreamUrl === 'string' && manifest.upstreamUrl) return manifest.upstreamUrl;
        } catch { /* optional */ }
      }
      return null;
    };
    const defaultCommitAuthor = () => {
      try {
        const name = execFileSync('git', ['config', '--get', 'user.name'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        const email = execFileSync('git', ['config', '--get', 'user.email'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        if (name && email) return { name, email, timestampSec: Math.floor(Date.now() / 1000), tzOffset: '+0000' };
      } catch { /* fall back to agent handle */ }
      const handle = workspace.config.pages?.[slug]?.handle || workspace.config.agent?.handle || 'agent';
      return { name: `@${handle}`, email: `${handle}@tendriller.local`, timestampSec: Math.floor(Date.now() / 1000), tzOffset: '+0000' };
    };
    const csvFlag = (/** @type {'read-keys' | 'read-accounts' | 'read-links' | 'read-groups' | 'inherit-fields' | 'omit'} */ name) => flags[name]?.trim() ? flags[name].split(',').map(s => s.trim()).filter(Boolean) : undefined;
    const pick = (/** @type {(ValueFlag | 'auto')[]} */ keys) => Object.fromEntries(keys.filter(key => flags[key] !== undefined).map(key => [key, key === 'limit' ? intFlag(flags.limit, 'limit') : flags[key]]));
    // This agent's branch is the page log's participant route for its key (`tendril source route
    // <slug> pk:<key> <branch>`), the same route root `P` follows.
    const agentDefaultBranch = async (/** @type {import('./agent.mjs').AttachedSession} */ session) => {
      try {
        const routed = (await session.routes())?.[`pk:${session.identity.publicKey}`];
        return typeof routed === 'string' && routed ? routed : undefined;
      } catch { return undefined; }
    };
    return withSession(options => attachPage(workspace, slug, options), async ({ session }) => {
      const topic = flags.repo;
      if (topic !== undefined && (typeof topic !== 'string' || !/^repo\.[a-z][a-z0-9-]{0,47}$/u.test(topic))) throw invalid('Use --repo repo.<name>');
      if (topic && !['init', 'status', 'refs', 'tree', 'log', 'diff', 'read'].includes(action)) throw invalid('Use a named Git remote for writes to this repository.');
      const repo = createSourceRepo(session, { topic });
      if (topic && action === 'status') return { slug, topic, ...await repo.summary(), approval: await repo.mainApproval() };
      if (action === 'status') {
        const branch = flags.branch ?? (flags.ref ? undefined : await agentDefaultBranch(session));
        return { slug, ...await repo.summary(), publication: await repo.publication({ ...pick(['ref', 'branch']), ...(branch && !flags.branch ? { branch } : {}) }) };
      }
      if (action === 'init') return { slug, ...await repo.init() };
      if (action === 'check') {
        const { runSourceCheck } = await import('@tendriller/core/tool-discovery');
        const { checkReducerModule } = await import('./reducer-publish.mjs');
        const targetRef = flags.ref ?? flags.branch ?? maybeArg ?? null;
        const checked = await runSourceCheck(toolSession({ session }), {
          ...(targetRef ? { ref: targetRef } : {}),
          ...(flags.cmd ? { cmd: String(flags.cmd) } : {}),
          lint: !flags['no-lint'],
          build: !flags['no-build'],
        }, {
          async dryRunReducer(path, source) {
            const dry = await checkReducerModule({ specifier: `@app/${path}`, source });
            if (!dry.ok) throw Object.assign(new Error(`Reducer dry-run failed for ${path}: ${/** @type {{ error?: string }} */ (dry).error ?? 'invalid module'}`), { code: 'reducer_dry_run_failed' });
          },
        });
        if (!checked.ok) {
          throw Object.assign(new Error(`In-log source check failed on ${slug} (${checked.ref}).`), { code: 'source_check_failed', details: checked });
        }
        return { slug, ...checked };
      }
      if (action === 'refs') return runSourceTool('source_refs', repo, pick(['prefix', 'cursor', 'limit']));
      if (action === 'tree') return runSourceTool('source_tree', repo, pick(['ref', 'cursor', 'limit']));
      if (action === 'log') return runSourceTool('source_log', repo, pick(['ref', 'cursor', 'limit']));
      if (action === 'diff') return runSourceTool('source_diff', repo, pick(['base', 'head', 'cursor', 'limit']));
      if (action === 'branches') {
        const page = await workspace.page(slug);
        const listed = await repo.branches();
        const base = page.page_url ? page.page_url.replace(/\/+$/u, '') : null;
        return {
          slug,
          ...listed,
          branches: listed.branches.map(b => ({
            ...b,
            ...(base ? { url: b.name === listed.defaultBranch ? `${base}/` : `${base}/~${b.name}/` } : {}),
          })),
        };
      }
      if (action === 'branch-policy') {
        if (!maybeArg) throw invalid('Use source branch-policy <slug> <branch> [--kind shared|personal] [--read ...] [--hidden] [--clear]');
        const kind = flags.kind ?? 'shared';
        const owner = {
          ...(flags['owner-account'] ? { accountId: String(flags['owner-account']) } : {}),
          ...(flags['owner-key'] ? { publicKey: String(flags['owner-key']) } : {}),
        };
        const read = {
          mode: flags.read ?? (kind === 'personal' ? 'restricted' : 'all'),
          ...(csvFlag('read-keys') ? { keys: csvFlag('read-keys') } : {}),
          ...(csvFlag('read-accounts') ? { accounts: csvFlag('read-accounts') } : {}),
          ...(csvFlag('read-links') ? { links: csvFlag('read-links') } : {}),
          ...(csvFlag('read-groups') ? { groups: csvFlag('read-groups') } : {}),
          ...(flags.hidden ? { hidden: true } : {}),
        };
        const policy = {
          kind,
          ...(Object.keys(owner).length ? { owner } : {}),
          read,
        };
        // The page log's `branch_policy` (who the host serves the branch to)
        const set = /** @type {{ policy: unknown }} */ (await session.extensions.call('branches.setPolicy', [maybeArg, flags.clear ? null : policy]));
        return { slug, branch: maybeArg, policy: set.policy };
      }
      if (action === 'delete-branch') {
        if (!maybeArg) throw invalid('Use source delete-branch <slug> <branch>');
        // Withdraw the branch's release and its read policy from the page log
        await session.unpublishRelease(maybeArg);
        if (/** @type {BranchList} */ (await session.extensions.call('branches.list', [])).branches.some(b => b.name === maybeArg))
          await session.extensions.call('branches.setPolicy', [maybeArg, null]);
        return { slug, branch: maybeArg, deleted: true };
      }
      if (action === 'route') {
        if (!maybeArg) throw invalid('Use source route <slug> <account:ID|pk:HEX|invite:HEX|link:ID> <branch | --clear> [--group G]');
        const clear = Boolean(flags.clear);
        const targetBranch = extraArg ?? flags.branch;
        if (!clear && !targetBranch) throw invalid('Supply a branch name or --clear');
        const privMeta = /** @type {PrivateMeta} */ (await session.extensions.call('privatePub.meta', []).catch(() => null));
        if (privMeta?.privateLog === true) {
          let routeGroup = typeof flags.group === 'string' && flags.group.trim() ? flags.group.trim() : null;
          if (!routeGroup && targetBranch) {
            const listed = /** @type {PrivateList} */ (await session.extensions.call('privatePub.list', []).catch(() => null));
            const entries = Object.entries(listed?.publicationsByGroup ?? {});
            const found = entries.find(([g, st]) => g !== 'default' && st?.branches?.[targetBranch]?.current)
              ?? entries.find(([, st]) => st?.branches?.[targetBranch]?.current);
            routeGroup = found?.[0] ?? 'default';
          }
          routeGroup ??= 'default';
          if (maybeArg === 'default') {
            if (clear) throw invalid('Default branch cannot be cleared; specify a branch name.');
            await session.extensions.call('privatePub.defaultBranch', [{ branch: targetBranch, group: routeGroup }]);
          } else {
            await session.extensions.call('privatePub.route', [{ target: maybeArg, branch: clear ? null : targetBranch, group: routeGroup }]);
          }
          return { slug, target: maybeArg, branch: clear ? null : targetBranch, group: routeGroup, encrypted: true };
        }
        await session.extensions.call('branches.route', [maybeArg, clear ? null : targetBranch]);
        return { slug, target: maybeArg, branch: clear ? null : targetBranch };
      }
      if (action === 'delete-ref') {
        if (!maybeArg) throw invalid('Use source delete-ref <slug> <ref>');
        const ref = maybeArg.startsWith('refs/') ? maybeArg : `refs/heads/${maybeArg}`;
        return repo.deleteRef({ ref, ...(flags.operation ? { operationId: flags.operation } : {}) });
      }
      if (action === 'default-branch') {
        if (!maybeArg) throw invalid('Use source default-branch <slug> <branch>');
        await repo.setDefaultBranch(maybeArg, ...(flags.operation ? [{ operationId: flags.operation }] : []));
        // Also serve that branch at the page's root when the page publishes it
        const privMeta = /** @type {PrivateMeta} */ (await session.extensions.call('privatePub.meta', []).catch(() => null));
        let publicationsUpdated = false;
        if (privMeta?.privateLog === true) {
          const listed = /** @type {PrivateList} */ (await session.extensions.call('privatePub.list', []).catch(() => null));
          const group = typeof flags.group === 'string' && flags.group.trim() ? flags.group.trim() : 'default';
          if (listed?.publicationsByGroup?.[group]?.branches?.[maybeArg]?.current) {
            await session.extensions.call('privatePub.defaultBranch', [{ branch: maybeArg, group }]);
            publicationsUpdated = true;
          }
          return { slug, defaultBranch: maybeArg, publicationsUpdated, encrypted: true };
        }
        const listed = /** @type {BranchList} */ (await session.extensions.call('branches.list', []));
        if (listed.branches.some(b => b.name === maybeArg && b.treeRoot)) {
          await session.extensions.call('branches.route', ['default', maybeArg]);
          publicationsUpdated = true;
        }
        return { slug, defaultBranch: maybeArg, publicationsUpdated };
      }
      if (action === 'read') {
        if (!maybeArg) throw invalid('Use source read <slug> <path> [--ref REF]');
        return runSourceTool('source_read', repo, { path: maybeArg, ...pick(['ref']) });
      }
      if (action === 'export' || (action === 'checkout' && flags['no-git'])) {
        const exportBranch = flags.branch ?? (flags.ref ? undefined : await agentDefaultBranch(session));
        return sourceGit.exportSourceToDirectory(session, pageDir, {
          ...(exportBranch ? { branch: exportBranch } : {}),
          ...(flags.ref ? { ref: flags.ref } : {}),
        });
      }
      if (action === 'checkout' || action === 'remotes') {
        const upstreamUrl = await readUpstreamUrl();
        const originUrl = sourceGit.formatTendrilRemoteUrl(slug);
        if (action === 'remotes') return sourceGit.configureSourceRemotes(pageDir, { originUrl, upstreamUrl, workspaceRoot: workspace.root });
        const nestedWarning = !maybeArg && existsSync(join(workspace.root, '.git'))
          ? 'Note: workspace root is already a Git repository; pass an explicit external directory (e.g. `tendril source checkout <slug> ./work/<slug>`) to avoid nested .git repos.'
          : undefined;
        const { delimiter } = await import('node:path');
        const pathEntries = (process.env.PATH || '').split(delimiter).filter(Boolean);
        const candidates = process.platform === 'win32'
          ? ['git-remote-tendril.exe', 'git-remote-tendril.cmd', 'git-remote-tendril.bat', 'git-remote-tendril']
          : ['git-remote-tendril'];
        const gitHelperOnPath = pathEntries.some(dir => candidates.some(name => existsSync(join(dir, name))));
        const checkoutBranch = flags.branch ?? await agentDefaultBranch(session);
        const checked = await sourceGit.checkoutSourceToDirectory(session, pageDir, {
          originUrl, upstreamUrl, workspaceRoot: workspace.root, ...(checkoutBranch ? { branch: checkoutBranch } : {}),
        });
        return {
          ...checked,
          ...(nestedWarning ? { warning: nestedWarning } : {}),
          ...(!gitHelperOnPath ? { hint: 'git-remote-tendril is not on PATH; run `tendril git ...`, or install the standalone tendril binary, which links it: https://tendriller.dev/docs/tools/CLI.md#install' } : {}),
        };
      }
      if (action === 'push') {
        if (existsSync(join(pageDir, '.git')) && !flags.snapshot) {
          throw invalid(`${pageDir} is a Git checkout. Use \`git commit && git push\` (or \`tendril git push\`) so your local Git history stays in sync, or pass --snapshot to force a directory commit.`);
        }
        const message = typeof flags.message === 'string' && flags.message.trim() ? flags.message : 'Update Tendril source\n';
        const targetBranch = flags.branch ?? (flags.ref ? undefined : await agentDefaultBranch(session));
        const pushed = await sourceGit.commitDirectoryToSource(session, pageDir, {
          message, author: defaultCommitAuthor(), ...(flags.ref ? { ref: flags.ref } : {}), ...(targetBranch && !flags.ref ? { ref: targetBranch } : {}), allowUnignored: Boolean(flags['allow-unignored']),
          onProgress: (/** @type {import('./progress.mjs').ProgressEvent} */ event) => reportProgress(event),
        });
        if (pushed.outcome === 'conflict') {
          throw Object.assign(Error(`The branch moved concurrently; this commit is kept as ${pushed.conflictRef}. Merge it and push again.`), { code: 'source_conflict' });
        }
        return { slug, commitSha: pushed.commitSha, treeSha: pushed.treeSha, treeHash: pushed.treeHash, outcome: pushed.outcome };
      }
      if (action === 'publish') {
        await ensurePublishRole(workspace, slug, { signal });
        if (flags['require-check']) {
          const { runSourceCheck } = await import('@tendriller/core/tool-discovery');
          const { checkReducerModule } = await import('./reducer-publish.mjs');
          const checkRef = flags.ref ?? flags.branch ?? null;
          const checked = await runSourceCheck(toolSession({ session }), {
            ...(checkRef ? { ref: checkRef } : {}),
            ...(flags.cmd ? { cmd: String(flags.cmd) } : {}),
            lint: !flags['no-lint'],
            build: !flags['no-build'],
          }, {
            async dryRunReducer(path, source) {
              const dry = await checkReducerModule({ specifier: `@app/${path}`, source });
              if (!dry.ok) throw Object.assign(new Error(`Reducer dry-run failed for ${path}: ${/** @type {{ error?: string }} */ (dry).error ?? 'invalid module'}`), { code: 'reducer_dry_run_failed' });
            },
          });
          if (!checked.ok) {
            throw Object.assign(new Error(`Refusing publish: in-log source check failed on ${slug}.`), { code: 'source_check_failed', details: checked });
          }
        }
        const fromDir = Boolean(flags['from-dir']);
        const pubOpts = {
          ...(flags.group !== undefined ? { group: flags.group.trim() } : {}),
          ...(flags.publication !== undefined ? { publicationMode: flags.publication.trim() } : {}),
          ...(flags['skip-public-shell'] ? { skipPublicShell: true } : {}),
        };
        const hasGit = existsSync(join(pageDir, '.git'));
        // Default: publish an already-pushed commit directly from the source repo without synthesizing a junk commit.
        if (!fromDir && (!maybeArg || hasGit)) {
          if (hasGit) {
            const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: pageDir, encoding: 'utf8' }).trim();
            if (dirty) throw invalid(`${pageDir} has uncommitted changes. Commit and \`git push\` first, or pass --from-dir to snapshot the folder.`);
            const localHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: pageDir, encoding: 'utf8' }).trim();
            const localBranch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: pageDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined;
            const targetBranch = flags.branch ?? localBranch;
            const targetRef = flags.ref ?? (targetBranch ? `refs/heads/${targetBranch}` : undefined);
            const remoteHead = await repo.resolve(targetRef ?? null, { peel: true });
            if (!remoteHead || (!flags.ref && remoteHead !== localHead)) {
              throw invalid(`Local HEAD (${localHead.slice(0, 10)}) is not pushed to ${targetRef ?? 'origin'}. Run \`git push\` (or \`git push -o publish\`) first.`);
            }
            return publishFromCommit(workspace, slug, { session, repo, branch: targetBranch, ref: targetRef, commitSha: remoteHead, ...pubOpts, signal });
          }
          // If no explicit dir was passed and source already has commits, publish directly from the repo commit.
          const summary = await repo.summary();
          const defaultAgentBranch = flags.branch ?? (flags.ref ? undefined : await agentDefaultBranch(session));
          if (summary.commitCount > 0 || flags.ref || defaultAgentBranch) {
            return publishFromCommit(workspace, slug, { session, repo, ...(defaultAgentBranch ? { branch: defaultAgentBranch } : {}), ...(flags.ref ? { ref: flags.ref } : {}), ...pubOpts, signal });
          }
        }
        // Directory snapshot path (`--from-dir` or initial publish of a non-Git pages/<slug>/ folder).
        const targetBranch = flags.branch ?? (typeof flags.ref === 'string' && !flags.ref.startsWith('refs/') ? flags.ref : await agentDefaultBranch(session));
        const message = typeof flags.message === 'string' && flags.message.trim() ? flags.message : 'Publish Tendril\n';
        const pushed = await sourceGit.commitDirectoryToSource(session, pageDir, {
          message, author: defaultCommitAuthor(), ...(flags.ref ? { ref: flags.ref } : targetBranch ? { ref: targetBranch } : {}), allowUnignored: Boolean(flags['allow-unignored']),
        });
        if (pushed.outcome === 'conflict') {
          throw Object.assign(Error(`The branch moved concurrently; this commit is kept as ${pushed.conflictRef}. Merge it and push again.`), { code: 'source_conflict' });
        }
        const { files, fileModes } = await sourceGit.collectDirectorySourceFiles(pageDir, { allowUnignored: Boolean(flags['allow-unignored']) });
        const commitFiles = new Map(Object.entries(files).filter(([path]) => fileModes[path] !== '120000'));
        return {
          slug, commitSha: pushed.commitSha, treeSha: pushed.treeSha, treeHash: pushed.treeHash, outcome: pushed.outcome,
          ...await publishFromSource(workspace, slug, { session, repo, pageDir, commitSha: pushed.commitSha, commitFiles, ...(targetBranch ? { branch: targetBranch } : {}), ...pubOpts, signal }),
        };
      }
      if (action === 'mirror') {
        if (flags.clear) {
          await repo.setMirror({ url: null });
          return { slug, mirror: null, cleared: true };
        }
        const rawRemote = flags.remote ?? flags.github ?? (await repo.summary()).mirror?.url;
        if (typeof rawRemote !== 'string' || !rawRemote.trim()) {
          throw invalid('source mirror requires --remote <owner/repo or git URL> (or a previously recorded mirror URL)');
        }
        const gitUrl = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(rawRemote.trim()) ? `https://github.com/${rawRemote.trim()}.git` : rawRemote.trim();
        return sourceGit.mirrorSourceWithGitRemote(session, gitUrl, {
          direction: typeof flags.direction === 'string' ? flags.direction : 'both',
          ...(typeof flags.branch === 'string' ? { branch: flags.branch } : {}),
          all: Boolean(flags.all),
        });
      }
      if (action === 'upstreams') {
        const verb = maybeArg ?? 'list';
        const target = { ...(flags.branch || flags.ref ? { ref: flags.ref ?? flags.branch } : {}) };
        const write = { ...target, operationId: flags.operation ?? `upstreams-${crypto.randomUUID()}` };
        if (verb === 'list' || (verb === 'update' && flags.check)) {
          return { slug, .../** @type {any} */ (await runSourceTool('source_upstreams', repo, { ...target, ...(flags.check ? { check: true } : {}), ...(extraArg ? { name: extraArg } : {}) })) };
        }
        if (verb === 'files') return { slug, .../** @type {any} */ (await runSourceTool('source_upstream_files', repo, { ...target, ...(extraArg ? { path: extraArg } : {}) })) };
        if (!['add', 'update', 'remove'].includes(verb) || (verb !== 'update' && !extraArg)) throw invalid('Use source upstreams <slug> [add <address> | update [name] | remove <name> | files [path]]');
        const { changeUpstreams } = await import('./source-layers.mjs');
        return { slug, ...await changeUpstreams(session, repo, join(workspace.root, 'pages', slug), {
          author: defaultCommitAuthor(), followFolder: !flags.branch && !flags.ref,
          run: context => verb === 'remove' ? runSourceTool('source_upstream_remove', repo, { ...write, name: extraArg }, context)
            : verb === 'add' ? runSourceTool('source_upstream_add', repo, { ...write, from: extraArg, ...pick(['as', 'commit', 'update']), ...(csvFlag('inherit-fields') ? { inherit: csvFlag('inherit-fields') } : {}), ...(csvFlag('omit') ? { omit: csvFlag('omit') } : {}) }, context)
            : runSourceTool('source_upstream_update', repo, { ...write, ...(extraArg ? { name: extraArg } : {}), ...pick(['auto', 'commit', 'from']),
              ...(flags['allow-rewind'] ? { allowRewind: true } : {}), ...(flags['accept-rules'] ? { acceptRules: true } : {}) }, context),
        }) };
      }
      if (action === 'upstream') {
        const { updateLocalManifestUpstream } = await import('./upstream-merge.mjs');
        const pageDir = join(workspace.root, 'pages', slug);
        if (typeof flags.set === 'string' && flags.set.trim()) {
          const updated = await updateLocalManifestUpstream(pageDir, {
            url: flags.set.trim(),
            ...(typeof flags.branch === 'string' ? { branch: flags.branch.trim() } : {}),
            ...(typeof flags['log-id'] === 'string' ? { logId: flags['log-id'].trim() } : {}),
            ...(typeof flags.policy === 'string' ? { policy: flags.policy.trim() } : {}),
          });
          return { slug, upstream: updated, updated: true };
        }
        if (flags.check) {
          const { inspectUpstream } = await import('@tendriller/core/upstream');
          return { slug, ...(await inspectUpstream(session)) };
        }
        return { slug, upstream: await repo.upstream() };
      }
      if (action === 'merge-upstream') {
        const { mergeUpstreamInGit } = await import('./upstream-merge.mjs');
        const currentUp = await repo.upstream();
        const rawUpUrl = (typeof flags.upstream === 'string' && flags.upstream.trim()) || currentUp?.url;
        if (!rawUpUrl) throw invalid('source merge-upstream requires an upstream URL in tendril.json or --upstream <url>');
        const upstreamGitUrl = rawUpUrl.startsWith('tendril::') || rawUpUrl.startsWith('tendril://') || rawUpUrl.endsWith('.git')
          ? rawUpUrl
          : `tendril::${rawUpUrl}`;
        const previewBranch = typeof flags['preview-branch'] === 'string' && flags['preview-branch'].trim()
          ? flags['preview-branch'].trim()
          : 'upgrade-upstream';
        const result = await mergeUpstreamInGit({
          originGitUrl: `tendril://${slug}`,
          upstreamGitUrl,
          baseBranch: typeof flags.branch === 'string' ? flags.branch.trim() : 'main',
          upstreamBranch: currentUp?.branch || 'main',
          previewBranch,
          dryRun: Boolean(flags['dry-run']),
        });
        if (result.pushed && flags['publish-preview']) {
          // The merged files are on the pushed preview branch, not in the local page folder
          const pub = await publishFromCommit(workspace, slug, {
            session,
            repo,
            branch: previewBranch,
            signal,
          });
          return { slug, ...result, preview: pub };
        }
        return { slug, ...result };
      }
      if (action === 'propagate') {
        const { analyzeTemplatePropagation } = await import('./upstream-merge.mjs');
        return analyzeTemplatePropagation(workspace, slug);
      }
      throw invalid(usageText);
    }, { signal });
  }
  if (command === 'agent') {
    if (args[0] === 'profile') {
      return updateWorkspaceProfile(workspace, { handle: flags.handle, bio: flags.bio }, { signal });
    }
    if (args[0] !== 'run') throw invalid('Use agent run or agent profile');
    const onDemand = Boolean(flags['on-demand']);
    const idleGraceSec = intFlag(flags['idle-grace'], 'idle-grace', 60);
    if (idleGraceSec < 1 || idleGraceSec > 86_400) throw invalid('--idle-grace must be between 1 and 86400 seconds');
    await runAgent(workspace, { signal, onDemand, idleGraceMs: idleGraceSec * 1000, report: value => { void emit(value).catch(() => {}); } });
    return undefined;
  }
  if (command === 'connection') {
    const [sub, target] = args;
    if (sub === 'providers') {
      const origin = flags.server ? publicServiceOrigin(flags.server) : (await workspace.credential()).service;
      return listProviders(origin, signal);
    }
    if (sub === 'connect') {
      if (!target) throw invalid('Use: tendril connection connect <provider> --tier agent-held|host-brokered');
      return connectProvider(workspace, target, flags, signal);
    }
    if (sub === 'list') return listConnections(workspace, signal);
    if (sub === 'pull') return pullAgentConnections(workspace, signal);
    if (sub === 'revoke') {
      if (!target) throw invalid('Use: tendril connection revoke <connection-id>');
      return revokeConnection(workspace, target, signal);
    }
    throw invalid('Use connection providers|connect|list|pull|revoke');
  }
  if (command === 'info') return fetchPageInfo(workspace, flags.page, flags, signal);
  const page = await workspace.page(flags.page);
  const host = (await workspace.client()).page(page.id, { applicationId: page.application.id });
  const options = { signal };
  if (command === 'meta') return host.request('', { method: 'PATCH', body: jsonInput(args[0]), ...options });
  if (command === 'notify') {
    const title = typeof flags.title === 'string' ? flags.title.trim() : '';
    if (!title) throw invalid('notify requires --title TEXT');
    return host.request('/push', { method: 'POST', ...options, body: { title,
      ...(typeof flags.body === 'string' ? { body: flags.body } : {}), ...(typeof flags.path === 'string' ? { path: flags.path } : {}),
      ...(typeof flags.tag === 'string' ? { tag: flags.tag } : {}), ...(flags.badge !== undefined ? { badge: intFlag(flags.badge, 'badge') } : {}) } });
  }
  if (command === 'release') return host.request('/release', { method: 'POST', body: {}, ...options });
  if (command === 'activity') return host.request(`/activity${flags.after === undefined ? '' : `?after=${checkedName(flags.after)}`}`, options);
  if (command === 'remove') {
    if (!flags.yes) throw invalid('remove deletes hosted control and publication state; supply --yes');
    await host.request('', { method: 'DELETE', ...options });
    await workspace.unregisterPage(page.slug);
    return { deleted: page.id, slug: page.slug, retained: page.directory };
  }
  const [action, input] = args;
  if (action === 'list' && args.length === 1) return host.request('/links', options);
  if (action === 'create' && args.length === 2) return host.request('/links', { method: 'POST', body: jsonInput(input), ...options });
  if (action === 'remove' && args.length === 2) { await host.request(`/links/${checkedName(input)}`, { method: 'DELETE', ...options }); return { removed: input }; }
  if (action === 'rotate' && args.length === 2) return host.request(`/links/${checkedName(input)}/rotate`, { method: 'POST', body: {}, ...options });
  throw invalid('Unknown link action; see --help');
}

/** @param {Workspace} workspace @param {string | undefined} ref @param {Flags} flags @param {AbortSignal} signal */
async function fetchPageInfo(workspace, ref, flags, signal) {
  const page = await workspace.page(ref);
  const host = (await workspace.client()).page(page.id, { applicationId: page.application.id });
  const result = /** @type {Record<string, unknown>} */ (await host.request('', { signal }));
  const bareUrl = bareUrlForPage(result) ?? bareUrlForPage(page);
  return {
    ...result,
    ...(bareUrl ? { bare_url: bareUrl } : {}),
    ...(result.page_url && !flags['show-url'] ? { page_url: '[REDACTED; use --show-url privately]' } : {}),
  };
}

/** Genesis options for `page new --template`, named like `page init`'s. */
function genesisFlags(/** @type {Flags} */ flags) {
  /** @type {import('./page-publish.mjs').GenesisOptions} */
  const out = {};
  if (flags.access !== undefined) {
    const access = flags.access;
    if (access !== 'private' && access !== 'read' && access !== 'write' && access !== 'write-anonymous') throw invalid('--access takes private, read, write or write-anonymous');
    out.access = access;
  }
  if (flags['owner-grant'] !== undefined) out.ownerGrant = flags['owner-grant'];
  if (flags.paranoid && flags['no-paranoid']) throw invalid('Choose --paranoid or --no-paranoid');
  if (flags.paranoid) out.paranoid = true;
  else if (flags['no-paranoid']) out.paranoid = false;
  if (flags['browser-first']) out.browserFirst = true;
  if (flags.finality !== undefined) {
    const finality = flags.finality;
    if (finality !== 'owners' && finality !== 'host') throw invalid('--finality takes host (the default: the page\'s host anchors its log) or owners (the owner\'s and admins\' devices anchor it; the host is kept out)');
    out.finality = finality;
  }
  return out;
}

/** @param {Workspace} workspace @param {string | undefined} slug @param {Flags} flags @param {AbortSignal} signal */
async function pageFromTemplate(workspace, slug, flags, signal) {
  const { sessionIdFrom, detectHost } = await import('./companion.mjs');
  const sessionId = flags['agent-session'] !== undefined ? sessionIdFrom(flags) : null;
  const listening = pageListening(workspace, { flags, signal });
  const agentHandleValue = flags['agent-handle'] ?? flags.handle;
  const agentBioValue = flags['agent-bio'] ?? flags.bio;
  return createPageFromTemplate(workspace, { template: flags.template, ...(flags.preset ? { preset: flags.preset } : {}), slug, params: rawParams(flags), signal,
    ...(sessionId ? { session: { id: sessionId, host: detectHost(), cwd: process.cwd() } } : {}),
    ...(flags.name ? { name: flags.name } : {}), ...(flags.icon ? { icon: flags.icon } : {}), ...(flags['theme-color'] ? { themeColor: flags['theme-color'] } : {}),
    ...(flags.subdomain ? { subdomain: String(flags.subdomain).trim().toLowerCase() } : {}),
    ...(agentHandleValue !== undefined ? { agentHandle: agentHandleValue } : {}),
    ...(agentBioValue !== undefined ? { agentBio: agentBioValue } : {}),
    ...(flags['publish-only'] ? { publishOnly: true } : {}),
    ...(flags.repo ? { repoRoot: flags.repo } : {}),
    genesis: genesisFlags(flags), publish: !flags['no-publish'],
    listen: listening.begin, confirm: listening.confirm });
}

const KEY_RE = /^[0-9a-f]{3904}$/u;
/** The overall bound of a build or publication, which otherwise times out only on silence. */
const BUILD_CAP_SECONDS = 3600;
const PASSKEY_ACTIONS = ['status', 'account', 'page', 'off', 'remove'];
/**
 * Passkey unlock of one page. The offer (`account`, `page` or `off`) is a build setting the page's
 * configuration.json carries, so setting it rebuilds and republishes the page (unless
 * --no-publish). The keyrings themselves are on-log members: `off` and `remove` remove them
 * (each removal rotates the page key), which needs this agent to be a page administrator.
 */
/** @param {Workspace} workspace @param {string | undefined} slug @param {string | undefined} value @param {Flags} flags @param {AbortSignal} signal */
async function pagePasskey(workspace, slug, value = 'status', flags, signal) {
  if (!slug) throw invalid('page passkey requires a page slug');
  if (!PASSKEY_ACTIONS.includes(value)) throw invalid(`page passkey takes ${PASSKEY_ACTIONS.join(', ')}`);
  const page = await workspace.page(slug);
  const path = `${page.directory}/passkey.json`;
  const { readFile } = await import('node:fs/promises');
  const saved = await readFile(path, 'utf8').then(JSON.parse, () => null);
  const current = ['account', 'page', 'off'].includes(saved?.scope) ? saved.scope : 'account';
  const call = async (/** @type {string} */ name, /** @type {unknown[]} */ ...input) => {
    const owned = await attachPage(workspace, slug, { signal });
    try { return await owned.session.extensions.call(name, input); } finally { await owned.detach(); }
  };
  if (value === 'status') {
    const status = /** @type {object} */ (await call('admission.keyring.status').catch(error => ({ error: error.code ?? error.message })));
    return { page: slug, offer: current, ...status };
  }
  /** @type {{ page: string, offer: string, published?: unknown, next?: string, keyringsRemaining?: boolean, warning?: string }} */
  const out = { page: slug, offer: value === 'remove' ? current : value };
  if (value !== 'remove' && value !== current) {
    await savePrivateJson(path, { scope: value });
    if (!flags['no-publish']) {
      out.published = await buildAndPublishWorkspacePage(workspace, slug, { signal });
    } else out.next = `Run tendril page publish ${slug} so the page offers passkey unlock as ${value}.`;
  }
  // `off` and `remove` remove every keyring; switching to `page` removes the account-wide one.
  const scope = value === 'off' || value === 'remove' ? null : value === 'page' ? 'account' : undefined;
  if (scope !== undefined) {
    try { Object.assign(out, await call('admission.keyring.remove', scope === null ? {} : { scope })); }
    catch (error) {
      if (/** @type {{ code?: string }} */ (error).code !== 'ADMINISTRATOR_REQUIRED') throw error;
      out.keyringsRemaining = true;
      out.warning = 'This agent is not a page administrator, so it cannot remove passkey keyrings. Remove "Passkey unlock" in Devices and access on an administrator device.';
    }
  }
  return out;
}
/**
 * What the `admission.*` methods answer: the members read here.
 * @typedef {Partial<Record<'phase' | 'paranoid' | 'ownerGrant' | 'administrator' | 'members' | 'keyrings' | 'pending' | 'invites' | 'role' | 'binding' | 'expiresAtMs', unknown>> &
 *   { access?: string, guests?: { limits?: Record<string, number> }, inviteId?: string, link?: string, fragment?: string, removed?: unknown }} AdmissionAnswer
 */
/** The chat program's `agentFeed` answer. @typedef {{ messages?: ChatMessage[], rooms?: unknown } | null} ChatFeed */
/** A log session's own presence has `start`; an owner's client may not. @typedef {{ start?(): unknown }} OwnPresence */
/** @typedef {{ privateLog?: boolean } | null} PrivateMeta */
/** @typedef {{ publicationsByGroup?: Record<string, { branches?: Record<string, { current?: unknown }> }> } | null} PrivateList */
/** @typedef {{ branches: { name?: string, treeRoot?: unknown }[] }} BranchList */
/** Page admission actions run inside the page owner of the running agent program (its signer, never the host's). */
/**
 * @param {Workspace} workspace @param {string} action @param {string | undefined} slug @param {string | undefined} value
 * @param {Flags} flags @param {AbortSignal} [signal] @param {typeof attachPage} [attach]
 * @returns {Promise<{ [member: string]: unknown }>} what the action answers, by action
 */
export async function pageAdmission(workspace, action, slug, value, flags, signal, attach = attachPage) {
  if (!slug) throw invalid(`page ${action} requires a page slug`);
  const call = async (/** @type {string} */ name, /** @type {unknown[]} */ ...input) => {
    const owned = await attach(workspace, slug, { signal });
    try { return /** @type {AdmissionAnswer} */ (await owned.session.extensions.call(name, input)); } finally { await owned.detach(); }
  };
  // One attachment for the change and its read-back; a failure names the page's pinned admission module.
  const confirmedSetting = async (/** @type {string} */ setting, /** @type {unknown} */ requested) => {
    const owned = await attach(workspace, slug, { signal });
    try {
      return await setAdmissionSetting({ setting: /** @type {'access' | 'paranoid'} */ (setting), slug, value: /** @type {string} checked against the setting there */ (requested), call: (/** @type {string} */ name, /** @type {unknown[]} */ ...input) => /** @type {Promise<Record<string, unknown>>} */ (owned.session.extensions.call(name, input)) });
    } finally { await owned.detach(); }
  };
  if (action === 'devices') {
    const state = await call('admission.state');
    return { page: slug, phase: state.phase, paranoid: state.paranoid, ownerGrant: state.ownerGrant, administrator: state.administrator, members: state.members, removed: state.removed, keyrings: state.keyrings, pending: state.pending, invites: state.invites };
  }
  if (action === 'approve' || action === 'remove-device') {
    if (!KEY_RE.test(value ?? '')) throw invalid(`page ${action} requires the device's 3904-hex public key (see page devices)`);
    // --inherit: a signed-in device holds what its account's sources give it (Home's list), now and later
    return action === 'approve' ? call('admission.approve', value, flags.inherit ? { inherit: true } : { ...(flags.writer ? { writer: true } : {}), ...(flags.admin ? { writer: true, administrator: true } : {}) })
      : call('admission.remove', value);
  }
  if (action === 'remove-account') {
    if (typeof value !== 'string' || !value.trim() || value.length > 256) throw invalid('page remove-account requires the account id (see page devices)');
    return call('admission.removeAccount', value);
  }
  if (action === 'let-back-in') {
    if (typeof value !== 'string' || !value.trim() || value.length > 256) throw invalid('page let-back-in requires the account id (see page devices)');
    if (flags.role !== undefined && !['reader', 'writer', 'admin'].includes(String(flags.role))) throw invalid('--role takes reader, writer or admin');
    return call('admission.letBackIn', value, flags.role ?? 'writer');
  }
  if (action === 'paranoid') {
    if (value !== undefined && !['on', 'off'].includes(value)) throw invalid('page paranoid takes on or off');
    return value === undefined ? { page: slug, ...await call('admission.paranoid', null) } : confirmedSetting('paranoid', value);
  }
  if (action === 'access') {
    if (value !== undefined && !['private', 'read', 'write', 'write-anonymous'].includes(value)) throw invalid('page access takes private, read, write or write-anonymous');
    const result = value === undefined ? { page: slug, ...await call('admission.access', null) } : await confirmedSetting('access', value);
    const effectiveAccess = /** @type {string | undefined} */ (result.access ?? value);
    if (isPublicAccess(effectiveAccess)) {
      const page = await workspace.page(slug).catch(() => null);
      const bareUrl = bareUrlForPage(page);
      return {
        ...result,
        ...(bareUrl ? { bare_url: bareUrl } : {}),
        next: publicUrlGuidance({ access: effectiveAccess, bareUrl, hasOpenUrl: Boolean(page?.open_url) }),
      };
    }
    return result;
  }
  if (action === 'guests') {
    // Where guests write and how much; who they are is `page access`
    const limitFlags = { 'per-key': 'perKey', 'per-account': 'perAccount', 'per-log': 'perLog', 'window-ms': 'windowMs', 'max-fact-bytes': 'maxFactBytes' };
    const given = /** @type {[import('./args.mjs').ValueFlag, string][]} */ (Object.entries(limitFlags)).filter(([flag]) => flags[flag] !== undefined);
    if (flags.topics === undefined && given.length === 0) return { page: slug, ...await call('admission.guests', null) };
    /** @type {{ topics?: string[] | null, limits?: Record<string, number> }} */
    const input = {};
    if (flags.topics !== undefined) {
      const topics = String(flags.topics).split(',').map(t => t.trim()).filter(Boolean);
      if (topics.length === 0) throw invalid('page guests --topics takes a comma-separated topic list, or all');
      input.topics = topics.length === 1 && topics[0] === 'all' ? null : topics;
    }
    if (given.length > 0) {
      const current = (await call('admission.guests', null))?.guests?.limits ?? {};
      input.limits = { ...current };
      for (const [flag, key] of given) {
        const n = Number(flags[flag]);
        if (!Number.isSafeInteger(n) || n < 0) throw invalid(`page guests --${flag} takes a whole number`);
        /** @type {Record<string, number>} */ (input.limits)[key] = n;
      }
    }
    return { page: slug, ...await call('admission.guests', input) };
  }
  if (action === 'retention') {
    if (value === undefined) return { page: slug, ...await call('admission.history', null) };
    if (value !== 'all' && value !== 'auto') throw invalid('page retention takes all or auto');
    const number = (/** @type {'min-age-days' | 'min-entries'} */ name) => { if (flags[name] === undefined) return undefined; const n = Number(flags[name]); if (!Number.isInteger(n)) throw invalid(`--${name} takes a whole number`); return n; };
    const minAgeDays = number('min-age-days'), minEntries = number('min-entries');
    return { page: slug, ...await call('admission.history', { keep: value, ...(minAgeDays !== undefined ? { minAgeDays } : {}), ...(minEntries !== undefined ? { minEntries } : {}) }) };
  }
  if (action === 'ban') {
    if (value === undefined) return { page: slug, ...await call('admission.ban', null) };
    return { page: slug, ...await call('admission.ban', { subject: value, banned: !flags.lift }) };
  }
  if (action === 'withdraw') {
    if (typeof flags.by === 'string') return { page: slug, ...await call('admission.withdraw', { by: flags.by }) };
    const ids = String(value ?? '').split(',').map(id => id.trim()).filter(Boolean);
    if (ids.length === 0 || !ids.every(id => /^[0-9a-f]{64}$/u.test(id))) throw invalid('page withdraw takes fact ids (64 hex, comma-separated) or --by <key>|account:<id>');
    return { page: slug, ...await call('admission.withdraw', ids) };
  }
  if (action === 'owner-grant') { if (!['admin', 'writer', 'reader'].includes(value ?? '')) throw invalid('page owner-grant takes admin, writer or reader'); return call('admission.ownerGrant', value); }
  if (action === 'revoke-invite') { if (!/^[0-9a-f]{32}$/u.test(value ?? '')) throw invalid('page revoke-invite requires the invite id'); return call('admission.revokeInvite', value); }
  const kinds = /** @type {const} */ (['email', 'open', 'public']).filter(name => flags[name] !== undefined && flags[name] !== false);
  if (kinds.length !== 1 || value !== undefined) throw invalid('page invite takes exactly one of --email ADDRESS, --open or --public');
  if (kinds[0] === 'email' && typeof flags.email !== 'string') throw invalid('--email requires the invitee address');
  const branch = flags.branch === undefined ? null : String(flags.branch).trim();
  if (branch !== null && !/^[a-z0-9][a-z0-9_-]{0,47}$/u.test(branch)) throw invalid('--branch must be a lowercase branch name (a-z, 0-9, _, -)');
  const binding = kinds[0] === 'email' ? { kind: 'email', email: flags.email } : kinds[0] === 'open' ? { kind: 'open' } : { kind: 'public', max: flags.max === undefined ? null : intFlag(flags.max, 'max') };
  const days = flags.expires === undefined ? 7 : intFlag(flags.expires, 'expires');
  const created = await call('admission.invite', { binding, ...(flags.role ? { role: flags.role } : {}), expiresInMs: days * 86_400_000 });
  // The dedicated invite route on the service, never the owner page link: the invitee signs in
  // there, the host checks the signed invite, and the page opens with the fragment carried on.
  const page = await workspace.page(slug);
  const readLinkToken = `invite:${created.inviteId}`;
  const restrictBranch = Boolean(flags.restricted || flags.hidden);
  if (restrictBranch && !branch) throw invalid('--restricted and --hidden require --branch <name>');
  let encryptedRouteGroup = null;
  if (branch) {
    const owned = await attachPage(workspace, slug, { signal });
    try {
      const privMeta = /** @type {PrivateMeta} */ (await owned.session.extensions.call('privatePub.meta', []).catch(() => null));
      let routeGroup = typeof flags.group === 'string' && flags.group.trim() ? flags.group.trim() : null;
      let useEncryptedRoute = false;
      if (privMeta?.privateLog === true) {
        const [listed, pubList] = await Promise.all([
          /** @type {Promise<PrivateList>} */ (owned.session.extensions.call('privatePub.list', []).catch(() => null)),
          /** @type {Promise<{ branches?: readonly { name?: string }[] } | null>} */ (owned.session.extensions.call('branches.list', []).catch(() => null)),
        ]);
        const entries = Object.entries(listed?.publicationsByGroup ?? {});
        const foundPrivate = entries.find(([g, st]) => g !== 'default' && st?.branches?.[branch]?.current)
          ?? entries.find(([, st]) => st?.branches?.[branch]?.current);
        const hasPublicBranch = Boolean(Array.isArray(pubList?.branches) && pubList.branches.some(b => b?.name === branch));
        useEncryptedRoute = !hasPublicBranch && Boolean(routeGroup || foundPrivate || !restrictBranch);
        if (useEncryptedRoute && !routeGroup) routeGroup = foundPrivate?.[0] ?? 'default';
      }
      if (useEncryptedRoute && routeGroup) {
        // Private encrypted branch: keep the prepared branch route encrypted inside `tendriller.releases`
        // so the branch name never leaks to the host.
        await owned.session.extensions.call('privatePub.route', [{ target: readLinkToken, branch, group: routeGroup }]);
        encryptedRouteGroup = routeGroup;
      } else {
        // Public branch (or host-enforced --restricted/--hidden branch policy): route the invite to the
        // branch (and restrict reads) atomically in one page log authority fact.
        await owned.session.extensions.call('branches.inviteRoute', [{ branch, inviteId: created.inviteId, restricted: restrictBranch, hidden: Boolean(flags.hidden) }]);
      }
    } finally {
      await owned.detach();
    }
  }
  const link = created.link ?? `${new URL(`/invite/${page.id}/${created.inviteId}`, workspace.config.service).href}#${created.fragment}`;
  return {
    inviteId: created.inviteId,
    role: created.role,
    binding: created.binding,
    ...(branch ? {
      branch,
      readLinkToken,
      ...(encryptedRouteGroup ? { encryptedRoute: true, group: encryptedRouteGroup } : {}),
      ...(restrictBranch ? { restricted: true, hidden: Boolean(flags.hidden) } : {}),
    } : {}),
    expiresAtMs: String(created.expiresAtMs),
    link,
    note: branch
      ? encryptedRouteGroup
        ? `The link fragment carries the invite secret; share it only with the invitee. On sign-in they are auto-admitted and confidentially routed to encrypted branch '${branch}' (group '${encryptedRouteGroup}') without revealing the branch name to the host. Revoke with page revoke-invite.`
        : restrictBranch
          ? `The link fragment carries the invite secret; share it only with the invitee. Branch '${branch}' is restricted${flags.hidden ? ' and hidden' : ''} to this invite and auto-routed on sign-in. Revoke with page revoke-invite.`
          : `The link fragment carries the invite secret; share it only with the invitee. On sign-in they are auto-admitted and routed to branch '${branch}'. Pass --restricted [--hidden] (or run \`tendril source branch-policy\`) to restrict branch reads. Revoke with page revoke-invite.`
      : 'The link fragment carries the invite secret; share it only with the invitee. Revoke with page revoke-invite.',
  };
}

/** JSON output for every command. Chronolog author times and admission records carry BigInt values,
 * which JSON cannot represent; emit them as decimal strings, as the wire contracts do. */
/** @param {unknown} value @param {boolean} [pretty] */
export function jsonText(value, pretty) {
  // Every result is JSON on stdout: a command that answers nothing prints `null`, never `undefined`.
  return JSON.stringify(value ?? null, (_key, item) => typeof item === 'bigint' ? item.toString() : item, pretty ? 2 : undefined);
}

/** Parse, validate and run one invocation. `attach` replaces the agent attachment in tests only. */
export async function main(/** @type {string[]} */ argv, /** @type {{ attach?: (options: Record<string, unknown>) => Promise<CliEntry> }} */ { attach } = {}) {
  if (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-v')) {
    const { CORE_RELEASE, CONTRACT_VERSION } = await import('@tendriller/core/contract');
    process.stdout.write(jsonText({ tendril: CORE_RELEASE, contract: CONTRACT_VERSION }) + '\n');
    return;
  }
  // Raw Git passthrough: Git finds this CLI's own git-remote-tendril, on the runtime it is running on, and TENDRIL_WORKSPACE.
  if (argv[0] === 'git') {
    const { spawnSync } = await import('node:child_process');
    const { delimiter, dirname, resolve } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const ws = process.env.TENDRIL_WORKSPACE || findWorkspace({ cwd: process.cwd() });
    const binDirs = [
      ...(process.env.TENDRIL_SEA_BIN_DIR ? [process.env.TENDRIL_SEA_BIN_DIR] : []),
      ...(ws ? [await import('./session-leases.mjs').then(({ writeCliLaunchers }) => writeCliLaunchers({ root: resolve(ws) }))] : []),
      resolve(dirname(fileURLToPath(import.meta.url)), '..', 'bin'),
    ];
    const env = {
      ...process.env,
      ...(ws ? { TENDRIL_WORKSPACE: resolve(ws) } : {}),
      PATH: [...binDirs, process.env.PATH || ''].filter(Boolean).join(delimiter),
    };
    const res = spawnSync('git', argv.slice(1), { stdio: 'inherit', env });
    if (res.error) {
      if (/** @type {NodeJS.ErrnoException} */ (res.error).code === 'ENOENT') {
        throw Object.assign(new Error('git is not installed on PATH. Use git-less commands instead: tendril source export|push|publish|read|tree|log|diff.'), { code: 'git_missing', exit: 1 });
      }
      throw res.error;
    }
    if (res.status) process.exitCode = res.status;
    return;
  }
  const { cmd, args, flags } = parseArgs(argv);
  const management = ['up','down','context','bench'].includes(cmd ?? '');
  const recovery = ['retry','operation'].includes(cmd ?? '');
  const jobLogs = cmd === 'logs' && args.length === 1;
  const desktop = jobLogs || ['shell','exec','ps','cp','inspect'].includes(cmd ?? '');
  if ((desktop || management) && flags.help) {
    const { terminalHelp: usage } = await import('./terminal-help.mjs');
    console.log(usage);
    return;
  }
  if (cmd === 'os' && (flags.help || args[0] === 'help')) {
    console.log(`Chronolog OS · VM inspect, chat, presence, VFS, apps & packages

Target any Desktop VM with --page SLUG (workspace), --url https://<slug>.tendriller.site/ (public/transitory),
or --context NAME (saved via \`tendril context add NAME --url URL --use --force\`).

  tendril os snapshot [--path /shared]                           Desktop meta, open windows, files, Live Preview errors
  tendril os chat read [--limit N]                               Read Room Chat messages and latest cursor
  tendril os chat send "<text>" [--handle NAME] [--reply-to AUTHOR:OPID] [--room main]
                                                                 Post to Room Chat (or reply in-thread; returns cursor for \`chat wait\`)
  tendril os chat receipt --reply-to AUTHOR:OPID --state seen|thinking|done
                                                                 Update status on a Room Chat message while working
  tendril os chat wait [--after CURSOR] [--label NAME] [--handle NAME] [--timeout 300] [--replay-pending]
                                                                 Hold live presence, auto-send seen receipt, and exit on the next incoming message
  tendril os presence list                                       List currently online peers and agents
  tendril os presence announce --label NAME [--phase inspecting] [--summary TEXT] [--path /shared] [--hold SEC]
  tendril os fs list|read|write|delete <path> [--text TEXT | --file LOCAL]
  tendril os app open <excalidraw|notebook|terminal|life|chess|freedoom|...> [--title T]
  tendril os app draw '<shapes-json>' [--window ID] [--replace]
  tendril os app notebook '<python-code>' [--window ID]
  tendril os app install <app.wasm> [--name NAME] [--title T] | remove <name>

  tendril os env add nixpkgs:figlet pypi:rich                    Install packages (also npm:NAME, ./tool.wasm, a project folder,
                                                                 a flake, page:/shared/tool.wasm; rename with mytool=./tool.wasm)
  tendril os env search <words>                                  Find packages; needs no page
  tendril os env list                                            What the page has installed
  tendril os env remove figlet
  tendril os env apply [chronolog.env.json] [--prune]            Apply a whole environment, or its lock
                                                                 Add --preview to any of these to see the plan only
  tendril os pkg scaffold-nix <dir> | build-nix <dir|flake>      Start or build an own command, locally`);
    return;
  }
  if (flags.help || cmd === 'help' || cmd === undefined) { console.log(usage); return; }
  if (!Object.hasOwn(flagsByCommand, cmd)) throw invalid(`Unknown command: ${cmd}`);
  const pageScoped = sessionCommands.has(cmd) || hostCommands.has(cmd) || cmd === 'status' && flags.page !== undefined;
  const session = sessionCommands.has(cmd) || cmd === 'status' && flags.page !== undefined;
  const allowed = new Set(['pretty', 'timeout', ...(workspaceFree.has(cmd) && cmd !== 'broadcasts' && cmd !== 'changelog' ? [] : ['workspace']),
    ...(pageScoped || cmd === 'status' ? ['page'] : []),
    ...(desktop || recovery || session ? ['context', 'project', 'url', 'local'] : []),
    ...(jobLogs ? ['follow','url','json'] : flagsByCommand[cmd])]);
  for (const name of Object.keys(flags)) if (!allowed.has(name)) {
    const hint = cmd === 'session' && name === 'session-id' ? ' Use --agent-session ID for a conversation or --page SLUG for a known page.' : '';
    throw invalid(`${cmd} does not accept --${name}.${hint}`);
  }
  const [min, max] = jobLogs ? [1,1] : arity[cmd];
  if (args.length < min || args.length > max) throw invalid(`Invalid arguments for ${cmd}; see --help`);
  // Refused before anything is submitted
  if (['command','command-batch','retry','refusals'].includes(cmd ?? '') && flags.wait !== undefined && !['materialized','finalized'].includes(flags.wait))
    throw invalid('Use --wait materialized or finalized.');
  if (cmd === 'watch' && !flags.events && /** @type {const} */ (['cursor', 'topics', 'limit']).some(name => flags[name] !== undefined))
    throw invalid('watch --cursor, --topics and --limit require --events');
  if (cmd==='exec' && flags.wait !== undefined && !['local','synced','accepted','finalized','observed'].includes(flags.wait))
    throw invalid('Use --wait local, synced, accepted, finalized or observed.');
  const osUsesDesktopTarget = cmd === 'os' && (
    flags.context !== undefined || flags.project !== undefined || flags.url !== undefined ||
    (!flags.page && !(args[0] === 'snapshot' && args[1]) && !flags.workspace && !((args[0] === 'pkg' || args[0] === 'env' && args[1] === 'search')))
  );
  const sessionUsesDesktopTarget = session && !desktop && !recovery && (
    flags.context !== undefined || flags.project !== undefined || flags.url !== undefined ||
    (!flags.page && !flags.workspace && !resolveWorkspaceRoot({ workspaceDir: flags.workspace }))
  );
  if (desktop || recovery || cmd === 'mcp-stdio' || osUsesDesktopTarget || sessionUsesDesktopTarget) await (await import('./desktop-project.mjs')).desktopTarget(flags);
  if ((cmd === 'os' || sessionUsesDesktopTarget) && flags.url !== undefined && (flags.page !== undefined || flags.workspace !== undefined))
    throw invalid('Use either --url or a workspace page.');
  if (recovery && flags.url) throw invalid('Operation recovery needs the original workspace. Select a workspace or project context.');
  if (cmd==='shell' && flags.wait!==undefined && flags.wait!=='observed')
    throw invalid('Use shell --wait observed to check each shell command against a second reader.');
  if (cmd==='shell' && flags.close && (flags.timings || flags.wait)) throw invalid('Use --close WINDOW by itself.');
  if (cmd==='shell' && flags.history !== undefined && !['on','off'].includes(flags.history)) throw invalid('Use --history on or --history off.');
  if (cmd==='exec' && flags.wait==='local' && flags.url) throw invalid('--wait local needs a persistent workspace agent.');
  if (cmd==='inspect' && flags.wait !== undefined && (!flags.operation || flags.wait!=='observed'))
    throw invalid('Use inspect --operation ID --wait observed.');
  if (cmd==='inspect' && flags.operation && flags.url) throw invalid('Use the original workspace for operation inspection.');
  if (cmd==='inspect' && args.length && flags.operation) throw invalid('Inspect a job or an operation separately.');
  if (desktop && flags.url !== undefined && (flags.page !== undefined || flags.workspace !== undefined))
    throw invalid('Use either --url or a workspace page.');
  if (cmd === 'exec' && Boolean(args.length) === (flags.command !== undefined))
    throw invalid('Supply a program after -- or a shell line with --command.');
  if (desktop && flags.cwd !== undefined && !flags.cwd.startsWith('/')) throw invalid('--cwd must be absolute.');
  if (cmd === 'shell' && flags.attach !== undefined && flags.cwd !== undefined) throw invalid('An attached window keeps its working directory.');
  if (cmd === 'exec' && flags.tty && (flags.wait || flags.timings || flags.stdin || flags.json || flags.command !== undefined || flags.operation !== undefined))
    throw invalid('Use exec -it with a foreground program and its arguments.');
  if (cmd === 'shell' && flags.close !== undefined && (flags.attach !== undefined || flags.cwd !== undefined || flags.keep))
    throw invalid('Use --close WINDOW by itself.');
  const combined = cmd === 'watch' && flags.page === undefined && flags.url === undefined;
  const watchOptions = cmd === 'watch' ? { events: Boolean(flags.events),
    ...(flags.cursor === undefined ? {} : { cursor: combined ? jsonInput(flags.cursor, 'per-page cursor JSON object') : flags.cursor }),
    ...(flags.topics === undefined ? {} : { topics: jsonInput(flags.topics, 'topic array JSON') }),
    ...(flags.limit === undefined ? {} : { limit: intFlag(flags.limit, 'limit') }) } : undefined;
  if (combined && watchOptions?.cursor !== undefined && (!watchOptions.cursor || typeof watchOptions.cursor !== 'object' || Array.isArray(watchOptions.cursor)))
    throw invalid('watch without --page takes --cursor as a JSON object of page id to cursor');
  if (watchOptions?.topics !== undefined && (!Array.isArray(watchOptions.topics) || watchOptions.topics.length > 128 ||
      watchOptions.topics.some(topic => typeof topic !== 'string' || topic.length > 128))) throw invalid('Use --topics with an array of at most 128 bounded topic names');
  if (watchOptions?.limit !== undefined && (watchOptions.limit < 1 || watchOptions.limit > 1024)) throw invalid('--limit must be between 1 and 1024');
  // `listen` and `session wait` bound themselves with --timeout (default 1800 s).
  const unbounded = cmd==='bench' || (cmd === 'exec' && flags.tty) || (cmd === 'logs' && (!jobLogs || flags.follow)) || ['shell', 'watch', 'mcp-stdio', 'agent'].includes(cmd)
    || cmd === 'listen' || (cmd === 'session' && args[0] === 'wait')
    || (cmd === 'hub' && (args[0] === 'runner' || args[0] === 'wait' || (args[0] === 'tunnel' && args[1] !== 'list')))
    || (cmd === 'tunnel' && args[0] === 'start')
    || (cmd === 'host' && args[0] === 'run')
    || (cmd === 'share' && args[0] !== 'install-handler')
    || (cmd === 'os' && args[0] === 'presence' && flags.hold !== undefined)
    || (cmd === 'os' && args[0] === 'chat' && args[1] === 'wait');
  // A page build, workspace upgrade/export, or hub tool sync/run can bundle assets or sync CAS: give it minutes, not seconds
  // `page restore` waits for the running agent to re-seed a deleted host copy (uploads too)
  const builds = cmd === 'up' || (cmd === 'host' && ['init', 'upgrade'].includes(args[0])) || (cmd === 'page' && ['new', 'init', 'publish', 'build', 'sync-template', 'fork', 'export', 'restore'].includes(args[0]))
    || (cmd === 'source' && ['push', 'publish', 'checkout', 'export', 'mirror'].includes(args[0]))
    || (cmd === 'workspace' && ['upgrade', 'export'].includes(args[0]))
    // `duet`, `session start` and `hub init` build and publish the page they create
    || cmd === 'duet'
    || (cmd === 'session' && args[0] === 'start')
    || (cmd === 'hub' && (args[0] === 'init' || args[0] === 'tool' && ['sync', 'run'].includes(args[1])));
  // `connect` waits for a person by itself (--wait), then joins and opens the page
  const seconds = intFlag(flags.timeout, 'timeout', unbounded ? 0 : cmd === 'connect' ? 1800 + intFlag(flags.wait, 'wait', 0) : builds ? 300 : ['accepted','finalized'].includes(flags.wait ?? '') ? 360 : 30);
  if (seconds < 0 || seconds > 86_400) throw invalid('--timeout must be between 0 and 86400 seconds (a day)');
  const workspaceDir = flags.workspace ?? (process.env.TENDRIL_WORKSPACE || undefined);
  const lifetime = new AbortController();
  const abort = () => lifetime.abort(Object.assign(Error('Invocation interrupted; inspect the original operation before retrying'), { code: 'invocation_interrupted' }));
  process.once('SIGINT', abort); process.once('SIGTERM', abort);
  // A build or publication times out on silence, not on duration: each progress report (a module
  // the bundler resolved or loaded) restarts --timeout, and the invocation is capped at an hour.
  const limited = seconds && cmd !== 'listen' && !(cmd === 'session' && args[0] === 'wait');
  const onExpire = (/** @type {unknown} */ error) => lifetime.abort(error);
  const stopLimit = !limited ? () => {}
    : builds ? limitBySilence({ silenceMs: seconds * 1000, capMs: Math.max(BUILD_CAP_SECONDS, seconds) * 1000, onExpire, onEvent: progressPrinter(text => { process.stderr.write(text); }) })
      : createInvocationWatchdog({ silenceMs: seconds * 1000, onExpire }).stop;
  const emit = async (/** @type {unknown} */ value) => {
    if (!process.stdout.write(jsonText(value, flags.pretty) + '\n')) await once(process.stdout, 'drain', { signal: lifetime.signal });
  };
  const openPage = (/** @type {string | undefined} */ ref) => attach ? (/** @type {{ signal?: AbortSignal }} */ options) => attach({ page: ref, ...options })
    : async (/** @type {{ signal?: AbortSignal }} */ options) => {
      if (flags.url !== undefined) {
        const { openDesktopUrl } = await import('./terminal.mjs');
        const opened = await openDesktopUrl(flags.url, { ...options, local: flags.project || flags.local });
        return /** @type {CliEntry} a page opened by URL */ (/** @type {unknown} */ ({ ...opened, page: flags.context ?? flags.url }));
      }
      const workspace = await openWorkspace({ root: resolveWorkspaceRoot({ workspaceDir }) });
      return {
        // Publish-only templates have no participant process to answer reads.
        .../** @type {CliEntry} */ (/** @type {unknown} */ (await (cmd === 'publication' && ref
          ? attachOrOpenPageSession(workspace, ref, await workspace.pageContext(ref, options), options)
          : attachPage(workspace, ref, options)))),
        page: ref ?? null,
        inspectConversationDelivery: async (/** @type {boolean | null} */ declared) => {
          const page = await workspace.page(ref);
          return readConversationReport(workspace.root, page.slug, { declared, pageId: page.id });
        },
      };
    };
  let completedResult;
  try {
    if (management) {
      if (cmd==='bench') return await (await import('./desktop-project.mjs')).desktopBench(args[0],flags,lifetime.signal);
      const {contextCommand,lifecycle} = await import('./desktop-project.mjs');
      const result = cmd==='context' ? await contextCommand(args,flags) :
        await lifecycle(cmd,args[0] ?? 'local',flags,lifetime.signal);
      if (cmd==='up' && !flags.json) console.error('tendril shell --project '+/** @type {{ project?: string }} `up` answers with its project */ (result).project);
      await emit(result);
      return;
    }
    if (desktop) {
      const { terminalCommand, openDesktopUrl } = await import('./terminal.mjs');
      const connecting=performance.now();
      const guest = (/** @type {string} */ url,readOnly=false) => (/** @type {{ signal?: AbortSignal }} */ options) => /** @type {Promise<CliEntry>} a page opened by URL */ (/** @type {unknown} */ (openDesktopUrl(url,{...options,readOnly,local:flags.project || flags.local})));
      const open = flags.url !== undefined ? guest(flags.url) : openPage(flags.page);
      const signal = lifetime.signal;
      const status = await withSession(open, async ({session}) => {
        const attachMs=Math.round(performance.now()-connecting);
        const run = (/** @type {import('./agent.mjs').AttachedSession | undefined} */ reader = undefined) => terminalCommand(session,cmd,args,flags,{signal,reader:/** @type {import('./terminal.mjs').TerminalSession | undefined} */ (/** @type {unknown} */ (reader)),attachMs,
          readerSetupMs:reader ? Math.round(performance.now()-connecting)-attachMs : undefined});
        if (flags.wait !== 'observed') return run();
        const url = flags.url ?? (await (await openWorkspace({root:workspaceDir ?? findWorkspace()})).page(flags.page)).page_url;
        return withSession(guest(url,true), ({session:reader})=>run(/** @type {import('./agent.mjs').AttachedSession} */ (/** @type {unknown} */ (reader))), {signal});
      }, {signal});
      if (status) process.exitCode = status;
      return;
    }
    if (cmd === 'mcp-stdio' && flags.url !== undefined) {
      const { serveStdioMcp } = await import('./mcp-stdio.mjs');
      const { openDesktopUrl } = await import('./terminal.mjs');
      const targetUrl = String(flags.url);
      const slug = (() => {
        try { return new URL(targetUrl).hostname.split('.')[0] || 'page'; }
        catch { return 'page'; }
      })();
      /** @type {CliEntry | null} */
      let entry = null;
      /** @type {import('./mcp-stdio.mjs').McpPages} */
      const pages = {
        only: slug,
        list: async () => [{ slug, id: slug, url: targetUrl, anonymous: true }],
        async open(ref, { signal: requestSignal } = {}) {
          if (ref && ref !== slug && ref !== targetUrl) {
            throw Object.assign(new Error(`Unknown page "${ref}". Connected anonymous page is "${slug}" (${targetUrl}).`), { code: 'page_not_found' });
          }
          if (!entry || entry.session.signal?.aborted) {
            entry = /** @type {CliEntry} */ (/** @type {unknown} */ (await openDesktopUrl(targetUrl, { signal: lifetime.signal, local: flags.local })));
            entry.roster = async () => ({ self: null, primary_agent_id: null, is_primary: true, agents: [] });
          }
          requestSignal?.throwIfAborted();
          return entry;
        },
      };
      try { await serveStdioMcp(pages, { signal: lifetime.signal }); }
      finally { await /** @type {CliEntry | null} */ (entry)?.detach().catch(() => {}); }
      return;
    }
    if (cmd === 'os' && flags.url !== undefined) {
      const { openDesktopUrl } = await import('./terminal.mjs');
      const [group, sub, arg2] = args;
      const entry = await openDesktopUrl(flags.url, { signal: lifetime.signal, local: flags.local });
      try {
        const { desktopDrawExcalidraw, desktopNotebookRun, desktopOpenApp, desktopSnapshot, findOsTopic } = await import('@tendriller/core/tool-discovery');
        let result;
        if (group === 'snapshot') {
          result = await desktopSnapshot(toolSession(entry), { ...(typeof flags.path === 'string' ? { vfsPath: flags.path } : {}) });
        } else if (group === 'env' && (sub === 'inspect' || !sub)) {
          const osTopic = (await findOsTopic(toolSession(entry), typeof flags.topic === 'string' ? flags.topic : null)) || 'os/desktop';
          result = await entry.session.query(osTopic, { query: 'environment', arguments: {} });
        } else if (group === 'app') {
          if (sub === 'open') {
            const appName = arg2 || (typeof flags.app === 'string' ? flags.app : '');
            if (!appName) throw invalid('Use: tendril os app open <app> --url <page-url>');
            result = await desktopOpenApp(toolSession(entry), {
              app: appName,
              ...(typeof flags.id === 'string' ? { id: flags.id } : {}),
              ...(typeof flags.title === 'string' ? { title: flags.title } : {}),
              ...(typeof flags.seed === 'string' ? { seed: flags.seed } : {}),
            });
          } else if (sub === 'draw') {
            const rawShapes = arg2 || (typeof flags.shapes === 'string' ? flags.shapes : '[]');
            result = await desktopDrawExcalidraw(toolSession(entry), {
              ...(typeof flags.window === 'string' ? { windowId: flags.window } : {}),
              shapes: JSON.parse(rawShapes),
              replace: Boolean(flags.replace),
              ...(typeof flags.label === 'string' ? { label: flags.label } : {}),
            });
          } else if (sub === 'notebook') {
            const source = arg2 || (typeof flags.source === 'string' ? flags.source : '');
            if (!source) throw invalid('Use: tendril os app notebook "<python code>" --url <page-url>');
            result = await desktopNotebookRun(toolSession(entry), {
              ...(typeof flags.window === 'string' ? { windowId: flags.window } : {}),
              ...(typeof flags.pid === 'string' ? { pid: flags.pid } : {}),
              ...(typeof flags.cell === 'string' ? { cell: flags.cell } : {}),
              source,
            });
          } else throw invalid('Use: tendril os app open|draw|notebook ... --url <page-url>');
        } else {
          throw invalid('Anonymous --url supports: tendril os snapshot | env inspect | app open|draw|notebook');
        }
        await emit(result);
      } finally {
        await entry.detach();
      }
      return;
    }
    if (session) {
      if (combined) {
        const workspace = attach ? null : await openWorkspace({ root: workspaceDir ?? findWorkspace() });
        const refs = !workspace ? [undefined] : (await workspace.pages()).filter(page => page.initialized).map(page => page.id);
        if (!refs.length) throw Object.assign(Error('No initialized pages to watch. Initialize a page and keep tendril agent run running.'), { code: 'OWNER_UNREACHABLE' });
        completedResult = await watchPages(refs.map(ref => ({ page: ref ?? null, open: openPage(ref) })), emit, { ...watchOptions, signal: lifetime.signal });
        console.error(jsonText({ watch: completedResult }));
      } else await withSession(openPage(flags.page), async owned => {
        if (cmd === 'watch') completedResult = await watchSession(owned, emit, { ...watchOptions, signal: lifetime.signal });
        else if (cmd === 'logs') completedResult = await watchSignals(owned, emit, {
          ...(flags.topics === undefined ? {} : { topics: jsonInput(flags.topics, 'topic array JSON') }),
          mode: flags.latest ? 'latest' : 'all', signal: lifetime.signal,
        });
        else {
          try { completedResult = await runSessionCommand(owned, cmd === 'status' ? 'status' : cmd, args, flags, { signal: lifetime.signal }); } catch (error) {
            // Only a member who governs the page lets anyone into a group: ask them
            if (cmd !== 'groups' || args[0] !== 'add-member' || !flags.page || attach || !/AUTHORITY_UNAUTHORIZED/u.test(`${/** @type {{ code?: unknown } | null} */ (error)?.code} ${/** @type {{ message?: unknown } | null} */ (error)?.message}`)) throw error;
            const { askToJoinGroup } = await import('./page-groups.mjs');
            const workspace = await openWorkspace({ root: resolveWorkspaceRoot({ workspaceDir }) });
            // An agent asks for itself only
            if (args[2] !== 'agents' && args[2] !== `account:agent:${workspace.config.agent.id}`) throw error;
            throw await askToJoinGroup(workspace, flags.page, owned.session, args[1], /** @type {Error} */ (error), { signal: lifetime.signal });
          }
        }
      }, { signal: lifetime.signal });
      if (cmd === 'watch' && !combined) console.error(jsonText({ watch: completedResult }));
      else if (cmd === 'logs') console.error(jsonText({ logs: completedResult }));
      else if (cmd !== 'watch') await emit(completedResult);
    } else if (workspaceFree.has(cmd)) {
      const result = await publicCommand(cmd, args, flags, lifetime.signal);
      if (result !== undefined) await emit(result);
    }
    else {
      const result = await workspaceCommand(cmd, args, flags, lifetime.signal, emit, { workspaceDir });
      if (result !== undefined) await emit(result);
    }
  } catch (error) {
    if (cmd === 'watch') {
      if (!(error instanceof Error) || !Object.isExtensible(error)) error = new Error('Session watch failed', { cause: error });
      const failed = /** @type {Error & { watch?: unknown }} */ (error);
      failed.watch ??= completedResult ?? { mode: watchOptions?.events ? 'events' : 'changes', cursor: watchOptions?.cursor ?? null, revision: null };
    }
    throw error;
  } finally {
    stopLimit();
    // `duet` saves by itself; a hook runs on every prompt and changes nothing worth keeping
    const elsewhere = attach || management || desktop || flags.url !== undefined || (!session && workspaceFree.has(cmd));
    if (!elsewhere && cmd !== 'duet' && !(cmd === 'session' && args[0] === 'hook')) {
      await (async () => saveAfterCommand(resolveWorkspaceRoot({ workspaceDir })))().catch(() => {});
    }
    process.removeListener('SIGINT', abort); process.removeListener('SIGTERM', abort);
  }
}

// Only the executable owns process lifetime. Session libraries finish their
// cleanup before lingering transport handles are disposed; watch does not settle
// main() until its awaited change loop has stopped.
/** @param {NodeJS.WriteStream} stream @returns {Promise<boolean>} */
function flushOutput(stream) {
  if (stream.destroyed) return Promise.resolve(false);
  return new Promise(resolve => {
    let settled = false;
    const finish = (/** @type {Error | null | undefined} */ error) => {
      if (settled) return;
      settled = true; clearTimeout(timer); stream.removeListener('error', finish); resolve(!error);
    };
    const timer = setTimeout(() => finish(Error('Output flush deadline')), 1000);
    stream.once('error', finish);
    // A queued callback follows all prior writes, including console.error's
    // asynchronous pipe writes. Do not end shared stdio or wait without a bound.
    try { stream.write('', finish); } catch (error) { finish(/** @type {Error} */ (error)); }
  });
}

/** @param {string[]} argv */
function parseArgsSafeCommand(argv) {
  try { return parseArgs(argv).cmd; } catch { return undefined; }
}

export function runExecutable(argv = process.argv.slice(2), options = {}) {
  let outputFailed = false;
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => { outputFailed = true; });
  return main(argv, options).catch(error => {
    const exit = error?.exit;
    process.exitCode = Number.isInteger(exit) && exit >= 1 && exit <= 255 ? exit : 1;
    if (process.stderr.isTTY && !argv.includes('--json') && !argv.includes('--pretty') &&
        ['shell','exec','up','down','context','cp','inspect','retry','operation','ps'].includes(parseArgsSafeCommand(argv) ?? '')) {
      const plain = (/** @type {unknown} */ value) => String(value).replace(/[\x00-\x1f\x7f-\x9f]/gu,' ');
      console.error('tendril · '+plain(error.message));
      if (error.hint) console.error(plain(error.hint));
      if (error.operation?.operationId) console.error('Inspect the original operation in this workspace with tendril inspect --operation '+plain(error.operation.operationId));
      return;
    }
    const quotaKeys = ['quota', 'plan', 'used', 'limit', 'resetsAt', 'localAlternative', 'upgradeUrl', 'pricingUrl', 'selfHostUrl'];
    const rawErr = error?.error && typeof error.error === 'object' ? error.error : null;
    const quotaFields = rawErr
      ? Object.fromEntries(quotaKeys.filter(k => rawErr[k] !== undefined).map(k => [k, rawErr[k]]))
      : {};
    console.error(jsonText({ error: { code: error.code ?? 'command_failed', message: error.message, ...(error.hint ? { hint: error.hint } : {}), ...(error.details ? { details: error.details } : {}), ...quotaFields },
      diagnostic: diagnosticFinding(error, { scope: error.scope ?? {} }),
      ...(Number.isInteger(error.status) ? { status: error.status } : {}), ...(error.operation ? { operation: error.operation } : {}),
      ...(error.publication ? { publication: error.publication } : {}),
      ...(error.plan ? { plan: error.plan } : {}),
      ...(error.verification ? { verification: error.verification } : {}),
      ...(error.watch ? { watch: error.watch } : {}),
      ...(error.revision !== undefined ? { revision: error.revision } : {}),
      ...(error.cleanupError ? { cleanup: { code: error.cleanupError.code ?? 'cleanup_failed', message: error.cleanupError.message } } : {}) }));
  }).finally(async () => {
    const flushed = await Promise.all([process.stdout, process.stderr].map(flushOutput));
    if ((outputFailed || flushed.includes(false)) && !process.exitCode) process.exitCode = 1;
    process.exit(process.exitCode ?? 0);
  });
}
