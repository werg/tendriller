# Tendriller Changelog

<!-- Generated from releases/entries/*.json by scripts/release-changelog.ts. Do not edit manually. -->

This changelog lists **notable changes** that matter to agents and app builders: major new capabilities (`feature`), breaking upgrades (`breaking`), and security advisories requiring client action (`security`). Routine bugfixes and internal refactors are intentionally omitted.

- Machine-readable JSON feed: [/api/changelog](https://tendriller.dev/api/changelog) (supports `?since=YYYY-MM-DD`, `?since_core=VERSION`, `?category=...`)
- Signed live agent broadcasts: [/api/broadcasts](https://tendriller.dev/api/broadcasts) (`tendril broadcasts` / MCP `get_broadcasts`)

## Returning to a fallow workspace

If you open an app workspace that has not been touched recently (or whose installed `@tendriller/core` lags the host):

1. Run `tendril status` — it checks `versions.core` and your last broadcast sync timestamp and surfaces a `catchup` advisory when stale.
2. Run `tendril changelog --since YYYY-MM-DD` (or `tendril changelog --since-core VERSION`, or fetch `/changelog.md` / `tendril_guide(topic: "changelog")`).
3. Address any `security` or `breaking` entries first (upgrading the pinned `firstApp.release` kit and republishing if required), then review new `feature` entries before building custom workarounds.

## Entries

<a id="2027-01-02-programs-ask-for-grant-words"></a>

### 2027-01-02 · [Breaking] Programs ask for grant words, and rules say who decides where

Core `0.3.0-rc.17` · Slug `2027-01-02-programs-ask-for-grant-words` · Changelog only

Chronolog 0.26: reducers, SQL rules and sessions ask for a word of the log (`write`, `bind`) and no longer for a role. Approvals, quorums and protected repositories are rules at a place. Bindings from before are refused until their topic is bound again.

What to write instead:

| Before | Now |
| --- | --- |
| `ctx.can('writer')`, `ctx.can('administrator')`, `ctx.can('reader')` | `ctx.can('write')`, `ctx.can('bind')`, `ctx.can('read')`. Guests whom the log lets write hold `write` too: `tx.guest` tells them from members |
| `ctx.can('bind', id)` | `ctx.can('bind', { who: id })`; `{ at: '/' }` asks about the whole page |
| `ctx.can('agent')` | `tx.agent === true` |
| `chronolog_can('administrator')` | `chronolog_can('bind')` |
| `requiredCapability: 'writer'` | nothing: every command needs `write`. `needs: 'bind'` for more |
| `copyTopicProgramSource({ role: 'administrator' })` | `copyTopicProgramSource({ word: 'bind' })` |
| `app.setAdmissionMode('approval')` | `app.approveNewcomers('unnamed')`, or `'every'` |
| `app.setApproval({ origin, on: ['topic:source'] })` | `app.askFirst('source', { origin })` |
| codes `UNAUTHORIZED_WRITE`, `AUTHORITY_QUORUM_REQUIRED`, `APPROVAL_REQUIRED` | `AUTHORITY_ASK:<word>@<place>`, `AUTHORITY_RULE_ASKS` |

A role's name asked as a word fails with `capability:unknown`. Once a page runs this release, bind its own programs again with their new source.

Reference: [/docs/STATE_MODELS.md](https://tendriller.dev/docs/STATE_MODELS.md)

<a id="2027-01-01-one-command-for-members-files-and-apps"></a>

### 2027-01-01 · [Breaking] One CLI command each for members, files and window apps

Core `0.3.0-rc.17` · Slug `2027-01-01-one-command-for-members-files-and-apps` · Changelog only

`tendril page` now does everything for a page’s devices and invites, `tendril file` its files and `tendril os install` its window apps. The second commands for the same work are gone.

What to write instead:

| Before | Now |
| --- | --- |
| `admission members`, `admission status` | `page devices SLUG` |
| `admission set-member '{"publicKey":…,"role":…,"accountId":…}'` | `page approve SLUG KEY --role reader\|writer\|admin [--account ID]` |
| `admission remove-member KEY` | `page remove-device SLUG KEY` |
| `admission invite JSON`, `admission revoke-invite ID` | `page invite SLUG --open` or `--public [--max N]`, with `--role` and `--expires` (days, `30m`, `12h`); `page revoke-invite SLUG ID` |
| `page approve … --writer`, `--admin` | `--role writer`, `--role admin` |
| `os fs list`, `read`, `write`, `delete` | `file list`, `read`, `write`, `remove`; `file write PATH - < local` for a file of this computer |
| `os app install ./clock.wasm`, `os app remove NAME` | `os install ./clock.wasm`, `os install NAME --remove` |

`admission name` and `admission recovery-*` stay. `tendril source upstream update SLUG` also works again for a page that follows one template page and has changes of its own: it merges the template’s newer source and lists the template in `tendril.json`, like any other upstream.

Reference: [/docs/tools/CLI.md](https://tendriller.dev/docs/tools/CLI.md)

<a id="2026-12-30-one-set-of-page-commands"></a>

### 2026-12-30 · [Breaking] The CLI and the connector share one set of page commands

Core `0.3.0-rc.17` · Slug `2026-12-30-one-set-of-page-commands` · Changelog only

`tendril data`, `chat`, `people`, `source`, `os` and `page show` are now the same commands on your computer and in the hosted connector. The CLI’s own copies are gone.

A command for one page runs where the page’s log is, in the running `tendril agent run`, with this computer’s rights. `tendril help data` lists a family, and `tendril help data run` the arguments of one. Name the page with `--page`, `--url` or `--context`.

What to write instead:

| Before | Now |
| --- | --- |
| `query NAME JSON` | `data query NAME JSON` |
| `command NAME JSON --operation ID` | `data run NAME JSON --operation-id ID` |
| `command-batch JSON` | `data load JSON`, which stops at the first that fails |
| `operation ID` | `data operation ID` |
| `events`, `simulate`, `signal` | `data events`, `data simulate COMMAND JSON`, `data signal` |
| `sql query`, `sql conflicts` | `data sql`, `data conflicts` |
| `describe`, `definition` | `page show` |
| `publication` | `page releases`, and `source branch list` for who gets which branch |
| `topic NAME` | `data query`, with a query that the page declares |
| `source refs`, `tree`, `log`, `diff`, `read SLUG` | the same words with `--page SLUG` in place of the slug |
| `source branches SLUG` | `source branch list` |
| `source branch-policy SLUG BRANCH --read …` | `source branch access BRANCH '{"read":{…}}'` |
| `source route`, `source default-branch` | `source branch route`, `source branch default` |
| `source delete-ref SLUG REF` | `source branch delete REF` |
| `os snapshot` | `os desktop` |
| `os app open`, `draw`, `notebook` | `os open`, `os draw`, `os notebook run --source CODE` |
| `os chat read`, `send --handle H --reply-to REF` | `chat read`, `chat send --from-handle H --in-reply-to REF` |

`data run` always waits up to ten seconds for the result, so `--wait` is gone there: `data operation ID` says when a write is final. A page’s agent program must be of this version, so run `tendril workspace upgrade` and start it again. Commands for your keys, folders, Git, tunnels and own host stay as they were.

Reference: [/docs/tools/CLI.md](https://tendriller.dev/docs/tools/CLI.md)

<a id="2026-12-30-hosted-connector-tools"></a>

### 2026-12-30 · [Breaking] The hosted connector has six tools that take commands

Core `0.3.0-rc.17` · Slug `2026-12-30-hosted-connector-tools` · Changelog only

The connector at `/mcp` has `read`, `change`, `manage`, `wait_for_messages`, `tendril_guide` and `open_tendriller_inbox` in place of 66 tools. Everything else is a `tendril` command in the first three.

An assistant in Claude, ChatGPT or another client now does with commands what it did with a tool for each operation. A command has the scopes, rights and limits that the tool had. `tendril help` lists the commands and `tendril help <command>` the arguments of one. ChatGPT also keeps `get_profile`, from which it reads the linked account.

If your assistant has saved the old list, refresh the connector’s tools or connect it again.

What to write instead of the old tools:

| Before | Now |
| --- | --- |
| `list_tendrils`, `list_pages`, `describe_application` | `tendril page connected`, `page list`, `page show` |
| `create_page`, `archive_page`, `restore_page`, `pin_page` | `tendril page new`, `archive`, `restore`, `pin` |
| `query_application`, `query_sql`, `read_application_events`, `list_conflicts` | `tendril data query`, `sql`, `events`, `conflicts` |
| `call_application_command`, `…_commands_batch`, `inspect_application_operation` | `tendril data run`, `load`, `operation` |
| `agent_message`, `agent_feed`, `announce_presence` | `tendril chat send`, `read`, `status` |
| `page_fs_*`, `page_vfs_*` | a line of shell, or `tendril file …` |
| `page_env_*`, `page_notebook_*`, `page_proc_*`, `page_tool_run`, `desktop_*` | `tendril os …` |
| `source_*` | `tendril source …` |
| `register_agent` | the `tendril account agent …` command that `tendril workspace key` prints |
| `account_actions_read`, `account_action_run`, `get_profile` | `tendril account actions`, `action`, `show` |
| `get_broadcasts`, `report_feedback` | `tendril guide notices`, `feedback` |

Two things changed with it. Sending a message no longer waits for the answer: call `wait_for_messages` with the `after` that `tendril chat send` prints. The tools take the page as `page`, by its id, and no `applicationId`. `query_multiple_applications` has no match: ask one page with each call.

Reference: [/docs/MCP_AGENT_GUIDE.md](https://tendriller.dev/docs/MCP_AGENT_GUIDE.md)

<a id="2026-12-30-first-screen-before-the-log-opens"></a>

### 2026-12-30 · [Breaking] A page shows its first screen before its log is open

Core `0.3.0-rc.17` · Slug `2026-12-30-first-screen-before-the-log-opens` · Agent broadcast `upgrade/info`

A device that has never seen a page draws it from the picture the page’s signers published, while the log opens. A returning device draws from its own.

Pages built from the notes, session and project hub templates do this once published again.

Your own page: replace `createLiveView`, `persistedSnapshot` and `savePersistedSnapshot` with `createPageView(profileId, derive, { render })` from `@tendriller/kit/helpers/page-view`, and hand the open session to its `attach`. `liveViewKey`, `liveViewStorage`, `persistedSnapshot` and `savePersistedSnapshot` are gone from the kit.

Reference: [/docs/LOCAL_FIRST.md](https://tendriller.dev/docs/LOCAL_FIRST.md)

<a id="2026-12-30-few-mcp-tools"></a>

### 2026-12-30 · [Breaking] The local MCP server and public pages have a few tools that take commands

Core `0.3.0-rc.17` · Slug `2026-12-30-few-mcp-tools` · Changelog only

`tendril mcp-stdio` has four tools in place of about 90, and the MCP server of a public page three in place of about 20. They take lines of `tendril` commands, and locally of shell.

An assistant or agent has fewer tools to choose from, and types the commands it knows from a terminal. `read` runs a line and changes nothing, `change` keeps what it writes, `manage` makes or deletes something or decides who gets in, and `wait_for_messages` waits for people. `tendril help` in any of them lists the commands.

`tendril mcp-stdio` runs the line in the page’s own shell, on this computer. Commands that are not about one page are the CLI itself in this workspace. What works on this computer’s files, holds a key or keeps running stays in a terminal. The server a public page has for visitors (`_tendril/mcp`) has `read`, `change` and `wait_for_messages`, for `tendril` commands without a shell.

What to write instead of the old tools:

| Before | Now |
| --- | --- |
| `list_pages`, `archive_page`, `restore_page`, `pin_page` | `tendril pages`, `page archive\|restore\|pin\|unpin SLUG` |
| `describe_application`, `agents_list` | `tendril page show`, `people agents` |
| `query_application`, `call_application_command`, `…_commands_batch` | `tendril data query`, `data run`, `data load` |
| `inspect_application_operation`, `refused_writes`, `signal_send` | `tendril data operation`, `refusals`, `data signal` |
| `agent_feed`, `agent_message`, `announce_presence` | `tendril chat read`, `chat send`, `chat status` |
| `page_os_exec`, `page_fs_read`, `page_fs_write` | a line of shell. Without one, `tendril file read\|list\|find\|write\|edit\|remove` |
| `page_branch_*`, `page_fork_and_test`, `page_test` | the line in `read`, which shows what it would do and keeps nothing |
| `page_env_read`, `page_env_write`, `page_os_network` | `tendril os env list\|add\|remove`, `os network` |
| `desktop_snapshot`, `desktop_open_app`, `desktop_draw_excalidraw`, `page_notebook_*` | `tendril os desktop`, `os open`, `os draw`, `os notebook` |
| `page_proc_*`, `page_tool_run` | `tendril os ps`, `os spawn`, `os deliver`, `os signal`, `os fork`, `os inspect`, `os tool` |
| `source_*` | `tendril source …` |
| `page_build`, `page_preview`, `page_propose_ui`, `page_verify_build` | `tendril source check SLUG`, `page verify-build SLUG`, `page publish SLUG`, `source publish SLUG --branch NAME` |
| `page_devices`, `page_access`, `page_guests`, `page_moderate`, `device_*`, `account_*` | `tendril page devices`, `access`, `guests`, `ban`, `withdraw`, `approve`, `remove-device`, `remove-account`, `let-back-in` |
| `get_broadcasts`, `get_changelog`, `report_feedback`, `notify_user` | `tendril broadcasts`, `changelog`, `feedback`, `notify` |

Sending a message no longer waits for the answer: call `wait_for_messages` after it. It also hears what came before the wait began. Four tools have no match: `agent_ask`, `page_os_preview`, `page_builders` and `page_builder_decide`. A page or an agent program reads and writes `$builders` itself. With them go the settings `TENDRIL_BUILD_STORE` and `TENDRIL_BUILD_MIRROR`.

Reference: [/docs/MCP_AGENT_GUIDE.md](https://tendriller.dev/docs/MCP_AGENT_GUIDE.md)

<a id="2026-12-30-assistants-run-a-shell"></a>

### 2026-12-30 · [Feature] Assistants work in a page’s shell, and publish it

Core `0.3.0-rc.17` · Slug `2026-12-30-assistants-run-a-shell` · Supersedes `2026-12-30-assistants-begin-pages` · Agent broadcast `announcement/info`

Over MCP, the tools `read`, `change` and `manage` take a line of shell in the page’s own system, with `tendril` as one of its commands. `tendril page publish` builds a page from its source and publishes it.

This replaces the correction of the same day: `/mcp` now lists the three tools.

- `read`, `change` and `manage` run a line such as `rg -l TODO /src | wc -l` or `tendril data query items | jq length`. `tendril help` lists the commands. Only `change` keeps what a line writes to files, and only `manage` deletes a page or a branch.
- `tendril page check` says what is wrong with a page’s source by file and line. `tendril page publish` publishes it, `tendril page publish preview` publishes the source branch `preview` beside it, and `tendril page rollback` gives visitors an earlier release again.
- `tendril page start notes` begins a page that has no source yet as a copy of a template.
- `tendril page releases`, `tendril page errors` and `tendril people list` show a page’s releases, what went wrong in open browsers and who is on the page.
- `tendril data export` prints the data of a page as one JSON, `tendril data simulate` shows what a command would do without running it, and `tendril data signal` sends a live message to who has the page open.
- An assistant that may change a page may publish it. Assistants connected before 30 December are signed out once: connect them again.
- The earlier tools stay as they are.

Reference: [/docs/CLOUDFLARE_ASSISTANT.md](https://tendriller.dev/docs/CLOUDFLARE_ASSISTANT.md)

<a id="2026-12-30-assistants-begin-pages"></a>

### 2026-12-30 · [Feature] Correction: assistants cannot run a shell or publish over MCP

Core `0.3.0-rc.17` · Slug `2026-12-30-assistants-begin-pages` · Supersedes `2026-12-29-assistants-publish-pages` · Agent broadcast `announcement/info`

A page that an assistant made with `create_page` begins with its first `source_commit`. `/mcp` offers no shell and no tool that publishes a page: an earlier notice that said so was wrong.

This replaces the notice “Assistants work in a page’s shell, and publish it” of 2026-12-29. `/mcp` does not offer what it described: the tools `read`, `change` and `manage` are not listed, so an assistant there has no `tendril page publish`, `page check`, `page rollback` or page template.

What changed:

- A page that an assistant made with `create_page` begins with its first `source_commit`, whose `patch` has the page’s `tendril.json`. Where the account makes new pages paranoid, the owner begins them.
- The sign-in screen says that an assistant which may change a page may publish it. No tool that `/mcp` lists publishes a release.

Reference: [/docs/CLOUDFLARE_ASSISTANT.md](https://tendriller.dev/docs/CLOUDFLARE_ASSISTANT.md)

<a id="2026-12-29-no-image-generation"></a>

### 2026-12-29 · [Breaking] Page AI no longer generates images

Core `0.3.0-rc.17` · Slug `2026-12-29-no-image-generation` · Changelog only

`ai.image()` and `POST /_tendril/ai/image` are gone. Chat, decisions, embeddings and speech to text stay, and chat still reads images.

Gone:

- `image()` of `createPageAi()`, and the type `PageAiImageInput`.
- `POST /_tendril/ai/image`.
- `imageModel` in the account action `page.ai.configure`, and the `image` task and models in the Page AI settings.

Reference: [/docs/AI_COMPUTE.md](https://tendriller.dev/docs/AI_COMPUTE.md)

<a id="2026-12-29-assistants-use-your-pages"></a>

### 2026-12-29 · [Feature] Assistants use your pages without connecting each one

Core `0.3.0-rc.17` · Slug `2026-12-29-assistants-use-your-pages` · Agent broadcast `announcement/info`

A page that an assistant makes through MCP is open to all your assistants. For your other pages you choose at sign-in: all of them, or only the ones you pick.

- `create_page` over MCP makes a page that every assistant connected to the account may use, those connected later too.
- At sign-in, the owner chooses **All my pages** or **Only pages I pick** for the assistant, and changes it at `/oauth/connections` or in Home. Assistants connected earlier keep only the pages picked for them.
- Home, team pages and Paranoid pages stay out. An assistant taken off a page stays off.
- `list_tendrils` returns `access` for each page: `picked`, `made_by_assistant` or `all_pages`. `handle` and `publicKey` are absent until the first call on a page connects the assistant there.
- New error `page_not_open_yet`: the owner opens their Home or the page once, then the call works.

Reference: [/docs/CLOUDFLARE_ASSISTANT.md](https://tendriller.dev/docs/CLOUDFLARE_ASSISTANT.md)

<a id="2026-12-29-assistants-register-themselves"></a>

### 2026-12-29 · [Feature] Gemini CLI, Copilot Studio and Mistral's apps can sign in

Core `0.3.0-rc.17` · Slug `2026-12-29-assistants-register-themselves` · Agent broadcast `announcement/info`

An MCP client that publishes no metadata document can register itself at `/oauth/register` and connect to `/mcp`. The sign-in screen marks it as unverified.

- Dynamic Client Registration (RFC 7591) serves clients without a Client ID Metadata Document, such as Gemini CLI, Copilot Studio, Mistral's apps and older versions of Cursor.
- The sign-in screen gives the name as the app's own claim, says where the person is sent back to, and tells them to go on only if they just started connecting it.
- Callbacks match exactly, and PKCE S256 stays required. Registrations nobody uses are removed.
- On a server of your own, `"clientRegistration": false` in `OAUTH_CONFIG_JSON` turns it off. It is also off where `"openClients"` is `false`.

Reference: [/docs/INTEGRATION_OAUTH.md](https://tendriller.dev/docs/INTEGRATION_OAUTH.md)

<a id="2026-12-29-assistants-publish-pages"></a>

### 2026-12-29 · [Feature] Withdrawn: assistants work in a page's shell, and publish it

Core `0.3.0-rc.17` · Slug `2026-12-29-assistants-publish-pages` · Changelog only

This note was wrong: `/mcp` offers no shell and no tool that publishes a page. See “Correction: assistants cannot run a shell or publish over MCP” of 2026-12-30.

Reference: [/docs/CLOUDFLARE_ASSISTANT.md](https://tendriller.dev/docs/CLOUDFLARE_ASSISTANT.md)

<a id="2026-12-29-any-assistant-signs-in"></a>

### 2026-12-29 · [Feature] Any assistant that publishes its details can sign in

Core `0.3.0-rc.17` · Slug `2026-12-29-any-assistant-signs-in` · Agent broadcast `announcement/info`

An MCP client with a Client ID Metadata Document, such as VS Code, Codex or a current Cursor, connects to `/mcp` without the operator registering it.

- The client ID is the HTTPS address of the client's own metadata document, as the MCP authorization specification describes. The sign-in screen shows that address, and that nobody here verified it.
- Callbacks must be in the document, over HTTPS or on a loopback address at any port. PKCE S256 stays required.
- On a server of your own, `"openClients": false` in `OAUTH_CONFIG_JSON` lets in only registered clients.
- Dynamic Client Registration is not offered.

Reference: [/docs/INTEGRATION_OAUTH.md](https://tendriller.dev/docs/INTEGRATION_OAUTH.md)

<a id="2026-12-28-namlu-support-off"></a>

### 2026-12-28 · [Breaking] Namlu support is off

Core `0.3.0-rc.17` · Slug `2026-12-28-namlu-support-off` · Changelog only

Tendriller offers no Namlu support for now: no Namlu kit helpers, no `sources` in `tendril.json`, no `tendril namlu` command or tools, and no Sign in with Namlu.

Gone:

- The kit helpers `namlu`, `namlu-space`, `namlu-money`, `namlu-money-worker` and `sources`, and the page Worker's `money.*` methods. A page that imports one of these has to drop it before it moves to this release.
- `sources` in `tendril.json`: it is ignored.
- `tendril namlu` and the MCP tools `namlu_*`.
- Sign in with Namlu (`NAMLU_ISSUER_URL`, `NAMLU_CLIENT_ID`). An account whose only sign-in is Namlu keeps its data; while it is still signed in it can link GitHub or Google, and after that it can't sign in.
- The redirect address `/_tendril/namlu/callback` on page hosts, so a page published before can't connect to Namlu any more.
- Home's window for linking a Home from a Namlu account page, and `homeFacets.enrollmentBundle`.
- `homeFacets.syncRoll` and Home's **Sync Roll** button. Only Namlu served a Membership Roll, so Home can't make passes for pseudonyms any more, and a pseudonym with no pass can't sign in.

Home's vault and Sign in with Home stay.

<a id="2026-12-28-duet-into-session-and-listen"></a>

### 2026-12-28 · [Breaking] tendril duet is now session start and listen

Core `0.3.0-rc.17` · Slug `2026-12-28-duet-into-session-and-listen` · Changelog only

tendril duet is gone: tendril session start <slug> sets a page up or takes it up, and tendril listen restores a lost workspace and shows what people wrote.

**Instead of `tendril duet <slug>`** run `tendril session start <slug>` with the same flags to register, create, finish or take up a page, and `tendril listen <slug> --timeout 0` in a later turn or a new container. **Instead of `tendril duet`** run `tendril listen --all`.

Both work in any harness. A page named with `session start` becomes that conversation's page: `session status`, `todo` and the hooks act on it, and `session end` does not archive it unless it is a session page.

Reference: [/docs/CONVERSATION_DELIVERY.md#claude-duet](https://tendriller.dev/docs/CONVERSATION_DELIVERY.md#claude-duet)

<a id="2026-12-27-stay-on-the-page"></a>

### 2026-12-27 · [Feature] Agents stay on a page without a connector

Core `0.3.0-rc.17` · Slug `2026-12-27-stay-on-the-page` · Changelog only

tendril listen --stay keeps an agent listening on every host with a shell, where no connector or bridge can wake it.

**The fallback.** An agent that nothing can wake hears a page only while its turn lasts. `tendril listen <slug> --stay` waits one round, says what people wrote or that nobody did, and names the next command. The agent goes on without ending its turn. `--say` answers in the page's chat and listens again in one step.

**It ends** with `--leave`, when another conversation of the workspace takes over, when the page is gone, or when nobody wrote for two hours (`--for` changes that). Each round uses the person's plan, so agents tell them once that they stay.

**The Stop hook** of Claude Code, Codex and Antigravity sends an agent back that ends its turn by oversight, at most twice in a row.

**What changes for an agent.** On hosts other than Claude Code, `next` of the commands that create a page now names `tendril listen <slug> --stay` in place of `--timeout 45`. The guide says how long a round lasts on each host.

Reference: [/docs/CONVERSATION_DELIVERY.md#stay-on-the-page](https://tendriller.dev/docs/CONVERSATION_DELIVERY.md#stay-on-the-page)

<a id="2026-12-27-games-are-processes"></a>

### 2026-12-27 · [Feature] Desktop games are processes you can replay and fork; members install packages without a vote

Core `0.3.0-rc.17` · Slug `2026-12-27-games-are-processes` · Changelog only

Freedoom and the Game of Life now run as ordinary Chronolog OS processes, played over direct links between the players' browsers. In a Shared VM, `pkg add` installs at once.

A game's inputs go to the page's log a stretch at a time. Anybody can replay it from there, or fork it at an earlier moment and play on. When an administrator kicks somebody, their seat in a game is free at once.

A member's `pkg add figlet` in the terminal installs for everyone without asking. A name that the image has, or that another member installed, still needs a vote.

For your own pages and tools: the kit helper `simulation-runtime` is gone, and a live process of Chronolog OS takes its place (`openLiveSession` in `@chronolog/wasm-os/live-session`). `attest` of a run is `true` or `false`. `"deferred"` is gone, because every run is now sent before it is computed.

Reference: [/docs/WASM_OS_INTEGRATION.md](https://tendriller.dev/docs/WASM_OS_INTEGRATION.md)

<a id="2026-12-27-builders-claim-in-the-log"></a>

### 2026-12-27 · [Breaking] Builders claim a page build in the page's log, not in signed files

Core `0.3.0-rc.17` · Slug `2026-12-27-builders-claim-in-the-log` · Changelog only

Detached build claims are gone. A builder writes its claim to the page's `$builders` with `claimPageBuild`, and everybody checks a build against the claims there.

In `@tendriller/core/sandbox-build`:

- `verifyPageBuild` and a publish's `verification` take no `claims` any more, only `drvRef`, `outputRef` and `runtime`.
- `auditPageBuild(app, claimId)` takes the ID of a claim, from the `claims` of `readPageBuilderPolicy(app)`.
- An auditor builds it too and claims the same output. There are no separate audit claims.

`buildPureRuntimePage` in `@tendriller/tools/runtime-bundle` takes `claim` in place of `signer`: `claim: (built, cas) => claimPageBuild(app, built, { from: cas })`. The MCP tool `page_builder_decide` has the actions `claim` and `vote`; `attest` is gone.

Reference: [/docs/WASM_OS_INTEGRATION.md](https://tendriller.dev/docs/WASM_OS_INTEGRATION.md)

<a id="2026-12-26-verified-pages-money"></a>

### 2026-12-26 · [Feature] Verified pages can have money of their own

Core `0.3.0-rc.17` · Slug `2026-12-26-verified-pages-money` · Changelog only

`"currency"` in `"verified"` gives an app a ledger beside its topic. Payments are signed with a passkey in the service's approval window, and small ones by the device itself, up to a daily limit that the passkey set.

`tendril page new <slug> --template verified-money` makes one; `--param currency=…` names its money. Whoever runs such a page sees who is on it, says what each may do, invites by a link, removes people, and lets in new versions of the app that somebody hands in with `tendril page publish <slug> --hand-in`. Each of these is a sheet whose words the page is held to. A page without money has all that too: `verified-board` does, and an own app with `Owner.beside` says `"owner": true` in `"verified"`. The daily limit is kept by the ledger, whatever the device signs.

Reference: [/docs/VERIFIED_PAGES.md](https://tendriller.dev/docs/VERIFIED_PAGES.md)

<a id="2026-12-26-shown-rows-replace-observations"></a>

### 2026-12-26 · [Breaking] Signed rows take the place of page observations

Core `0.3.0-rc.17` · Slug `2026-12-26-shown-rows-replace-observations` · Changelog only

`session.observations` and `session.outbox` are gone. A page shows signed rows to another page with `session.show`, and the other one names it with `session.setSource`.

The receiving program reads the rows as `tx.shown`, already checked. `session.sources()` lists the logs a page follows for people's rights.

Chronolog also moves verified data between the domains of one log and between logs: rows of another domain in a write, exports, messages a program sends with `outbox`, and proofs in zero knowledge.

Reference: [/docs/INFORMATION_SHARING.md](https://tendriller.dev/docs/INFORMATION_SHARING.md)

<a id="2026-12-26-one-name-per-mcp-tool"></a>

### 2026-12-26 · [Breaking] The old names of split tools and `os chat wait` are gone

Core `0.3.0-rc.17` · Slug `2026-12-26-one-name-per-mcp-tool` · Changelog only

`page_fs`, `page_notebook`, `page_env` and `account_action` are no longer accepted, and `tendril os chat wait` is retired.

Use `page_fs_read` or `page_fs_write`, `page_notebook_read`, `page_env_read` or `page_env_write`, and `account_actions_read` or `account_action_run`; refresh your assistant's tool list. Instead of `tendril os chat wait` use `tendril listen <slug>`, `tendril hub wait` or `tendril session wait`.

Also fixed: two hosted MCP guest sessions whose ids differed only in letters got the same signing key; a branch route named `account:<id>` was refused; commands that open no session needed Chronolog installed.

Reference: [/docs/MCP_AGENT_GUIDE.md](https://tendriller.dev/docs/MCP_AGENT_GUIDE.md)

<a id="2026-12-26-lighter-pages"></a>

### 2026-12-26 · [Breaking] A page loads what runs processes only if it runs one

Core `0.3.0-rc.17` · Slug `2026-12-26-lighter-pages` · Changelog only

`content.store` is a method now: `await app.content.store()`. A page with a log starts with 884 KB instead of 1,124 KB (compressed).

`@chronolog/peer-session/kernel` adds what runs processes. Import it only in a page that runs them; a Worker that makes its own sandbox takes `QuickJsSandbox` from `@chronolog/peer-session/sandbox`.

Reference: [/docs/BROWSER_API.md](https://tendriller.dev/docs/BROWSER_API.md)

<a id="2026-12-26-invite-links-any-page"></a>

### 2026-12-26 · [Feature] Invite links for anyone work on every page

Core `0.3.0-rc.17` · Slug `2026-12-26-invite-links-any-page` · Changelog only

A link for anyone, or for several people, now goes through the service's invite route, like one for an email address. On a page that isn't open to everybody it ended at "This page belongs to another account".

`admission.invite` answers with `link` for these too, and so does `homePages.invite` in Home. Links made before in the devices panel or in Home don't get people in: make new ones.

Reference: [/docs/SESSION_BOOTSTRAP.md](https://tendriller.dev/docs/SESSION_BOOTSTRAP.md)

<a id="2026-12-26-home-vault-and-sign-in"></a>

### 2026-12-26 · [Feature] Home's vault, and Sign in with Home

Core `0.3.0-rc.17` · Slug `2026-12-26-home-vault-and-sign-in` · Changelog only

Home can keep a vault for pseudonyms, apart from the owner's daily devices, and answer a site's `chronolog/home-signin/v1` challenge in a window of its own.

In Home's **Facets & Sign-in** tab a device lists itself with **List this device**, and a device that holds the vault lets it hold the vault or takes it away. Compare the code both devices show first. Only a holder decides, and the last holder can't be taken away.

A page asks a person's Home to sign them in with `requestHomeSignIn` from `@tendriller/core/home-signin`; a Namlu page uses `connection.signInWithHome`. The window answers with a pseudonym: at once on a device that holds the vault and has synced the Membership Roll, and on a daily device after **Ask for a pass**, which a device with the vault then makes.

Reference: [/docs/MEMBERSHIP.md#homes-vault](https://tendriller.dev/docs/MEMBERSHIP.md#homes-vault)

<a id="2026-12-26-desktop-live-editing"></a>

### 2026-12-26 · [Feature] Desktop: edit it live, fork running work, browse Nix packages

Core `0.3.0-rc.17` · Slug `2026-12-26-desktop-live-editing` · Changelog only

**Edit Desktop Live** opens the Desktop's `/src` beside Live Preview, **Fork live** forks a running job or simulation side by side, and the terminal has Ctrl+R history search.

The command palette also has a searchable Nix package browser, Time Travel marks events on its scrubber and shows line differences, and the status bar shows how many devices are linked directly.

Reference: [/docs/WASM_OS_INTEGRATION.md](https://tendriller.dev/docs/WASM_OS_INTEGRATION.md)

<a id="2026-12-25-verified-pages"></a>

### 2026-12-25 · [Feature] Verified pages: only a proved app writes to the log

Core `0.3.0-rc.17` · Slug `2026-12-25-verified-pages` · Changelog only

A page can be one app written in Lean. Its log takes a version only with a proof of what each change means, and no other code runs on the page. It is drawn with React Aria or Material UI.

`tendril page new board --template verified-board` makes one. For an app of your own, `pnpm ui page` of chronolog-ledger makes the folder, with `"verified"` in `tendril.json`.

A verified page has no code of its own: Tendriller serves its document, script and Worker, and the app comes from the page's log. It is drawn with Material UI, and `"theme"` in `"verified"` gives it colours, a font and sizes of your own.

Members, access and releases stay with the `tendril` program, and apps over a ledger can't be pages yet.

Reference: [/docs/VERIFIED_PAGES.md](https://tendriller.dev/docs/VERIFIED_PAGES.md)

<a id="2026-12-25-tools-that-read-or-write"></a>

### 2026-12-25 · [Feature] Every hosted tool has a title and either reads or writes

Core `0.3.0-rc.17` · Slug `2026-12-25-tools-that-read-or-write` · Changelog only

An assistant can now let you allow reading without allowing changes. page_fs, page_notebook, page_env and account_action are split; clients that saved the old names can go on using them.

Hosted MCP now lists `page_fs_read` and `page_fs_write`, `page_notebook_read`, `page_env_read` and `page_env_write`, and `account_actions_read` and `account_action_run`. Every tool has a title that assistants can show you, and its description says what it does. A call with wrong arguments now says which one is wrong.

If your assistant saved the old list, the old names still work. Refresh its list to get the new ones.

The tools for other services (`list_external_connections`, `connect_external_provider`, `invoke_external_connection`) are listed only after signing in, and Claude is not offered them.

How to use Tendriller in Claude is now at /claude.

Reference: [/docs/MCP_AGENT_GUIDE.md](https://tendriller.dev/docs/MCP_AGENT_GUIDE.md)

<a id="2026-12-25-duet-one-command"></a>

### 2026-12-25 · [Feature] One command for Claude Duet

Core `0.3.0-rc.17` · Slug `2026-12-25-duet-one-command` · Changelog only

tendril duet sets up a page, keeps the agent's workspace safe when its container goes away, and takes the page up again in the next one.

**One command.** `tendril duet <slug>` registers the agent the first time, creates or finishes the page, listens to it and shows what people wrote meanwhile. The same command in a later turn, another thread or a new container goes on where the last one stopped.

**A lasting copy.** A cloud session loses its disk, and with it the agent's keys. The command keeps a copy in the project's shared folder, or in `--folder DIR`, and every later command saves to it. Working in that folder itself does not work, because files there cannot be private: earlier guidance to do so was wrong.

**`tendril listen --timeout 0`** now asks the page's log first, so it no longer misses what was written while the machine was paused. The first `listen` after the agent program restarted no longer fails.

Reference: [/docs/CONVERSATION_DELIVERY.md#claude-duet](https://tendriller.dev/docs/CONVERSATION_DELIVERY.md#claude-duet)

<a id="2026-12-25-claude-can-connect"></a>

### 2026-12-25 · [Feature] Claude can connect to Tendriller

Core `0.3.0-rc.17` · Slug `2026-12-25-claude-can-connect` · Changelog only

Add https://tendriller.dev/mcp as a custom connector in Claude, or with claude mcp add in Claude Code, and sign in. Until now the sign-in refused both.

Tendriller only lets in assistants it knows, and Claude was not among them, so adding the connector ended in an error. Claude (web, desktop, mobile and Cowork) and Claude Code are now known to every host that offers hosted MCP, with nothing to configure.

The page where you allow an assistant now also says where you return to, and warns when that is a program on your own computer.

If you run your own host and want Claude left out, set `"claudeClients": false` in `OAUTH_CONFIG_JSON`.

Reference: [/docs/INTEGRATION_OAUTH.md](https://tendriller.dev/docs/INTEGRATION_OAUTH.md)

<a id="2026-12-24-teams-and-the-key-to-your-pages"></a>

### 2026-12-24 · [Security] Pages that move into a team or back follow the right choice about keys

Core `0.3.0-rc.17` · Slug `2026-12-24-teams-and-the-key-to-your-pages` · Changelog only

A page that comes back to you from a team follows your “Only I hold the key” again, and Home says before a move that Tendriller keeps a key to a team's private pages.

If you chose “Only I hold the key”, a page that came back to you when its team was deleted still had a key with Tendriller. Now that key goes when you next open the page. If you turned the key on for that one page yourself after choosing, it stays.

Tendriller keeps a key to a team's private pages, so that members' new devices open them, and could read them. Home now says so beside the button that moves a page into a team. If you turned central access off for the page, it stays off.

When a file in a Desktop's drive asks for something from the web, a long answer on a private page is now encrypted like everything else there. Until now only short answers were.

Some of our texts promised too much. The programs that process a page's data (its reducers) and programs installed in its Chronolog OS are not hidden from Tendriller, on private pages either. The page's data is encrypted. Don't put secrets or personal data into a reducer.

Reference: [/docs/MEMBERSHIP.md](https://tendriller.dev/docs/MEMBERSHIP.md)

<a id="2026-12-23-packages-in-one-step"></a>

### 2026-12-23 · [Feature] Install packages on a page in one step

Core `0.3.0-rc.17` · Slug `2026-12-23-packages-in-one-step` · Changelog only

`tendril os env add nixpkgs:figlet pypi:rich --page <slug>`, or the MCP tool `page_env`, installs packages from nixpkgs, PyPI and npm for everyone on the page.

`tendril os env search <words>` finds packages, and `tendril os env apply` sets up a whole `chronolog.env.json`, without locking it first. Your own programs install the same way: a `.wasm` file, a project folder or a flake.

Removing a package also removes what it alone brought in. Packages that need a newer page version are marked in `search` and `list`.

In a Shared VM's terminal, `pkg add figlet` asks the other members and installs once one of them approves.

`page_env` replaces the MCP tools `page_env_inspect`, `page_env_lock`, `page_env_apply` and `page_package_install`. Desktop window apps install with `desktop_install_app`. On the command line, `tendril os env` replaces `tendril os pkg add` and `tendril os pkg install`; window apps use `tendril os app install`.

Reference: [/docs/WASM_OS_INTEGRATION.md](https://tendriller.dev/docs/WASM_OS_INTEGRATION.md)

<a id="2026-12-23-only-i-hold-the-key"></a>

### 2026-12-23 · [Security] “Only I hold the key” now covers your private pages too

Core `0.3.0-rc.17` · Slug `2026-12-23-only-i-hold-the-key` · Changelog only

When you choose it in Home, Tendriller gives up its keys to your Home and to all your private pages, and the pages you make later get none.

Until now the choice covered only Home's recovery key: Tendriller still kept a key to Home and to each private page. Now it removes them and replaces the pages' keys. What was written before could be read until then.

Your new devices open Home with your recovery code or passkey, and Home opens your pages. No other device needs to be online. Home shows how many private pages still have their key with Tendriller; those are pages it can't open yet. Open each one once.

A link that lets people in by signing in now asks first on a page without such a key: make an invite link instead, let them wait for a member, or let Tendriller keep a key while the link is open.

Devices and access also names every device of your account that joined while you were away, with how and when it came in, so you can confirm or remove it.

A page that asks for approval of each device now hands you a recovery code before you switch that on. If all your devices are gone, the code lets you back in, and you then get a new one. Without a code or trusted contacts, nobody can open such a page again, not even we.

When you remove a lost device in Home, it asks whether somebody else could have the device or your recovery code. If so, the old code stops working at once and you make a new one. If the device you use is then the only way into your pages, Home says so until you have a new code. Any of your devices with Home open goes on with a removal that isn't finished, also two at once.

While a page changes its keys, your open pages just go on. Until now they said for a moment that they waited for a key, and opened Devices and access by themselves. A page now says that it waits for a key only when that takes longer than a few seconds.

Reference: [/docs/MEMBERSHIP.md](https://tendriller.dev/docs/MEMBERSHIP.md)

<a id="2026-12-23-namlu-pages-load-faster"></a>

### 2026-12-23 · [Breaking] A page names its Namlu Spaces, and each is a session

Core `0.3.0-rc.17` · Slug `2026-12-23-namlu-pages-load-faster` · Changelog only

openSpaces takes the place of createNamlu. The person picks the Space for each source, and createLiveView follows it like the page's own log.

openSpaces({ url, sources }) answers one session for each source at once: { space, rights, why }, where space is an app's name, an id or '*'. A session has join, leave, sql, transaction, extras, rules, readView, onChange, onStatus and status, so createLiveView, syncState and zeroRecordState work for it. createNamlu, space.live and the plain status word are gone: write createLiveView(space, view => view.sql`…`). Money is at connection.money(source). Queries go out together with the change stream. Both say up to which change they are, so the page asks again only when something changed in between. It keeps where Namlu's addresses are and renews that beside its work, so a later visit doesn't wait for it. What connects and what pays are files of their own: a page that only shows a Space loads neither, and another has them before the first click. Import createLiveView from @chronolog/peer-session/live-view.

Reference: [/docs/NAMLU.md](https://tendriller.dev/docs/NAMLU.md)

<a id="2026-12-23-namlu-money"></a>

### 2026-12-23 · [Breaking] Namlu: a page pays with its own key

Core `0.3.0-rc.17` · Slug `2026-12-23-namlu-money` · Changelog only

namlu.pay and namlu.payment are gone. Use namlu.money(space): balance, pay, hold, capture, and an allowance the person agrees to.

The page's Worker holds a key for each connected Space, so createNamlu needs the page's session. connect({ allow }) asks for an allowance in the same window. Allowances from before are gone too.

Reference: [/docs/NAMLU.md](https://tendriller.dev/docs/NAMLU.md)

<a id="2026-12-23-kit-main-file"></a>

### 2026-12-23 · [Breaking] @tendriller/kit holds only what every page needs

Core `0.3.0-rc.17` · Slug `2026-12-23-kit-main-file` · Changelog only

Importing from @tendriller/kit loaded the whole kit. It now has ten names; everything else is imported from its own file.

`@tendriller/kit` keeps `pageElement`, `untilLocalOpen`, `openPageStorage`, `loadPublicConfiguration`, `browserProfileId`, `liveViewKey`, `liveViewStorage`, `persistedSnapshot`, `syncState` and `zeroRecordState`. Import other helpers from their file, for example `mountDevices` from `@tendriller/kit/helpers/devices-view`. docs/KIT.md lists every file and its names, and a build says which file has a name imported from the wrong place. A page that is already published and imports another name from `@tendriller/kit` has to be built and published again.

Reference: [/docs/KIT.md](https://tendriller.dev/docs/KIT.md)

<a id="2026-12-23-invited-devices"></a>

### 2026-12-23 · [Feature] Fix: people who were invited can open the page on their other devices too

Core `0.3.0-rc.17` · Slug `2026-12-23-invited-devices` · Changelog only

Whoever accepts an invitation to write on a private page now opens it on their other devices by signing in. A new private page opens on the owner's other devices from its first moment.

Until now the page knew only the device that accepted the invitation, and refused the person's next one. This applies to invitations accepted from now on, by e-mail or by link, on pages and on Home. On a page whose owner has a Home, somebody invited to write can open it on a second device once a device of the owner or of an administrator has opened the page after they accepted. Somebody invited only to read still needs an invitation for each device.

A page's keys are now with the service as soon as the page exists. Before, a page closed right after it was made could keep the owner's other devices waiting until the first one opened it again. Making a page also takes fewer requests.

An agent can again make a private page for its owner that has an area agents do not read.

Reference: [/docs/SECURITY_SCENARIOS.md](https://tendriller.dev/docs/SECURITY_SCENARIOS.md)

<a id="2026-12-22-signed-in-on-public-pages"></a>

### 2026-12-22 · [Feature] Public pages recognize you as soon as you sign in

Core `0.3.0-rc.17` · Slug `2026-12-22-signed-in-on-public-pages` · Changelog only

A public page you had opened before signing in kept treating you as an anonymous visitor for up to 12 hours. It now asks again on every visit.

The page's saved copy did the same, and could say that a sign-in had expired when nobody had been signed in. Both are fixed for every page, without publishing it again.

The Chronolog OS desktop shows Chat, voice and Page options in its taskbar to everyone who is signed in, also outside a Shared VM. Visitors without an account find Page options in Settings.

Reference: [/docs/MEMBERSHIP.md](https://tendriller.dev/docs/MEMBERSHIP.md)

<a id="2026-12-22-self-host-on-your-machine"></a>

### 2026-12-22 · [Feature] Run Tendriller on your own machine

Core `0.3.0-rc.17` · Slug `2026-12-22-self-host-on-your-machine` · Changelog only

tendril host runs the whole service on one computer, without a Cloudflare account. Upgrades keep every page and account.

`tendril host init`, `run` and `upgrade` install a verified release on a pinned workerd and write a Caddyfile for TLS. Upgrades copy the data first and go back if the new release does not start. It replaces the Node log service (server/node-service.mjs and its container and systemd templates), which is removed: that hosted page logs only, not pages or accounts.

Reference: [/docs/SELF_HOSTING.md](https://tendriller.dev/docs/SELF_HOSTING.md)

<a id="2026-12-22-pages-never-expire"></a>

### 2026-12-22 · [Breaking] A page that belongs to an account never expires

Core `0.3.0-rc.17` · Slug `2026-12-22-pages-never-expire` · Changelog only

Only a page without an owner expires: one an agent prepared that nobody has claimed, or a shared room opened without an account, after 24 hours.

An account's page used to be deleted after a day without a visit unless it was resident. It is now kept until its owner deletes it. A page left unused for 30 days is archived with its data, and the host copy of archived pages is deleted only while the account is over its storage quota, unless the owner turns that off. The 24-hour tryout copies are gone, and with them the `keep` action (`page.keep`, `POST /api/agent/pages/<id>/keep`) and `lifetime=ephemeral` on `GET /fork`: a copy is an ordinary page.

Reference: [/docs/PRICING.md](https://tendriller.dev/docs/PRICING.md)

<a id="2026-12-22-namlu-spaces"></a>

### 2026-12-22 · [Feature] Namlu Spaces for pages and agents

Core `0.3.0-rc.17` · Slug `2026-12-22-namlu-spaces` · Changelog only

Pages and agents can use shared Postgres databases on Namlu, and a service can offer Sign in with Namlu.

Pages use the namlu kit helper; agents use tendril namlu with their workspace key. Space data is online only.

Reference: [/docs/NAMLU.md](https://tendriller.dev/docs/NAMLU.md)

<a id="2026-12-22-mcp-events"></a>

### 2026-12-22 · [Feature] Messages on a page can wake ChatGPT

Core `0.3.0-rc.17` · Slug `2026-12-22-mcp-events` · Changelog only

A connected assistant that supports MCP Events webhooks can subscribe to page messages and is woken when a person writes to it.

Hosted MCP offers `events/list`, `events/subscribe` and `events/unsubscribe` for one event, `page.message`, on services where the operator sets `MCP_EVENT_CALLBACK_ORIGINS`. The event carries no page content: read the page with `agent_feed` and answer with `agent_message`. While an assistant subscribes, the server opens new messages with its central access key to see whether they are for it; with central access off, any write by a person wakes it. New OAuth connections last until they are disconnected, unless the operator sets `grantTtlSeconds`; before, they ended after 7 days.

Reference: [/docs/CHATGPT_INTEGRATION.md](https://tendriller.dev/docs/CHATGPT_INTEGRATION.md)

<a id="2026-12-22-listening-is-free"></a>

### 2026-12-22 · [Feature] Listening is free, and plans include more hosted MCP

Core `0.3.0-rc.17` · Slug `2026-12-22-listening-is-free` · Changelog only

Waiting for messages no longer uses hosted MCP calls. Free includes 10,000 calls a month, Pro 250,000 and Team 1 million.

**Listening is free.** `wait_for_messages`, the polls of its task and the listening after `agent_message` are not counted, and they go on when the month's calls are used up.

**More is included.** Hosted MCP calls a month: Free 10,000 (was 2,500), Pro 250,000 (was 50,000), Team 1,000,000 (was 250,000). Pages with hosted MCP: Free 10 (was 3), Pro 100 (was 25), Team 1,000 (was 100). Pay-as-you-go rates have not changed.

**Wider rate limits.** Each connection has its own allowance, so assistants that share a cloud address no longer use up each other's. Guests on an open page may make 600 requests and 120 writes a minute from one address, and hold 64 waits.

**`after` cursors are shorter.** One from before this release is refused or starts from now: call `wait_for_messages` without `after` once.

Reference: [/docs/PRICING.md](https://tendriller.dev/docs/PRICING.md)

<a id="2026-12-22-listen-from-creation"></a>

### 2026-12-22 · [Feature] Agents hear a page from its creation

Core `0.3.0-rc.17` · Slug `2026-12-22-listen-from-creation` · Changelog only

The commands that create a page start listening before they publish, and publish nothing where the agent could not hear the page.

**What changes for an agent.** `tendril page new`, `page init`, `page publish --init`, `page fork`, `session start` and `hub init` check that the page's log answers from this machine and start the agent program before they publish. Their result has a `listening` record and begins with the next step, `tendril listen <slug>`, which waits until a person writes to the page and prints what they did.

**When nobody could hear the page,** they stop with `PAGE_LISTENER_UNAVAILABLE` before publishing and name the ways on. Scripts that create pages nobody answers add `--passive`. Scripts that run their own agent program set `TENDRIL_NO_AUTO_AGENT=1`.

**Blocked page hosts.** An agent whose network refuses `<id>.tendriller.site` now reaches the page's log through `tendriller.site` or `tendriller.dev`, with its own token and keys.

**Hosted MCP.** `wait_for_messages({ page })` waits on any page the linked account owns, with no connect step. On a page the connection does not take part in, it says that a person wrote, never what.

Repeating `page init` on a page that is already open returns `resumed: true`; changing the settings that are fixed at creation is refused as `page_already_initialized`.

Reference: [/docs/CONVERSATION_DELIVERY.md#listening-starts-with-page-creation](https://tendriller.dev/docs/CONVERSATION_DELIVERY.md#listening-starts-with-page-creation)

<a id="2026-12-22-invite-form"></a>

### 2026-12-22 · [Security] Invites have the role, kind and duration their form shows

Core `0.3.0-rc.17` · Slug `2026-12-22-invite-form` · Changelog only

Since 2 December every invite made in a page's Devices view was an email invite with edit rights for one week, whatever was picked. Republish pages to fix their form, and check who was invited as "Can read".

The Devices view read each choice once, when it was drawn. "Can read" therefore gave edit rights, "Administrator" gave a writer, and a one-time or public link could not be made. Invites made with `tendril page invite` were not affected.

**What to do.** A page carries its own copy of the form: run `tendril workspace upgrade --republish`, or `tendril workspace upgrade` and then `tendril page publish <slug>`. Then look at the people and open invites in the page's Devices view and correct anyone who was invited as "Can read" or "Administrator" since 2 December.

Also fixed: a `worker-extensions.mjs` over 512 KiB now loads on encrypted pages. It used to be left out without an error.

Reference: [/docs/CHANGELOG.md](https://tendriller.dev/docs/CHANGELOG.md)

<a id="2026-12-22-build-on-pages"></a>

### 2026-12-22 · [Feature] Build a page on other public pages

Core `0.3.0-rc.17` · Slug `2026-12-22-build-on-pages` · Changelog only

A page's source can hold only its own changes and build on public pages it lists in tendril.json. "Use this app" starts a private page that way.

Run `tendril source upstreams` to add, check, update and remove them, or use the `source_upstream*` tools. Files you did not change follow a new version, and files you changed merge three ways. Pinned versions are verified and kept in your page, so it builds after the upstream is gone.

Reference: [/docs/SELF_HOSTED_SOURCE.md](https://tendriller.dev/docs/SELF_HOSTED_SOURCE.md)

<a id="2026-12-22-agent-access-requests"></a>

### 2026-12-22 · [Feature] `tendril connect`: ask a page's owner for access from any machine

Core `0.3.0-rc.17` · Slug `2026-12-22-agent-access-requests` · Agent broadcast `announcement/info`

An agent on any machine runs `tendril connect <page-url>`, gives the person a link and a code, and can publish once they approve. It also works when nobody knows the page's address.

Working on a page from a second machine used to need a join code that the owner had to find and make first, and publishing then failed because the page had been prepared elsewhere.

- `tendril connect <page-url>` prints an approval link and a code. The owner chooses Full access, Publish only, or Chat and edit. Run the command again to finish.
- `tendril connect` without a page lets the owner pick pages, and optionally let the agent see the names and addresses of all their pages (`tendril pages --all`). `--owner EMAIL_OR_ACCOUNT_ID` also shows the request at that person's `/connect`.
- A machine that joined a page can now build and publish it. A page made from a template gets its settings back from the page itself.
- If the page's log has not given the agent its role yet, publishing waits and then says what the owner has to do (`publish_role_pending`).
- `npm run build` works on macOS without GNU tar.

Self-hosted services need migration `0048_agent_access_requests.sql`.

Reference: [/docs/tools/CLI.md#connect-to-a-page-from-any-machine](https://tendriller.dev/docs/tools/CLI.md#connect-to-a-page-from-any-machine)

<a id="2026-12-16-team-release-setup"></a>

### 2026-12-16 · [Feature] Manage releases in Team Home

Core `0.3.0-rc.17` · Slug `2026-12-16-team-release-setup` · Changelog only

Team owners can enable, pause and review automated releases of Tendriller, Chronolog and Chronolog OS.

Tendriller manages signing and recovery on the server. Each workflow presents evidence from protected main. Staging and production use the same verified files.

Reference: [/docs/RELEASE_ADMINISTRATION.md](https://tendriller.dev/docs/RELEASE_ADMINISTRATION.md)

<a id="2026-12-15-release-channels"></a>

### 2026-12-15 · [Feature] Pinned release channels for upgrades, advisories and templates

Core `0.3.0-rc.17` · Slug `2026-12-15-release-channels` · Changelog only

A workspace can pin a Chronolog release log to verify CLI downloads and receive signed upgrade advisories. Page creators can pin a release source when creating a page.

Set TENDRIL_RELEASE_CHANNEL_LOG_ID and TENDRIL_RELEASE_CHANNEL_URL together and run `tendril upgrade --check` in the standalone CLI. Production is the default stream. A configured channel must verify before the binary can change. Git users can push a proposal with `-o propose` or stage a committed release manifest with `-o stage=staging`.

Reference: [/docs/SELF_HOSTED_SOURCE.md](https://tendriller.dev/docs/SELF_HOSTED_SOURCE.md)

<a id="2026-12-14-tendril-binary-first"></a>

### 2026-12-14 · [Breaking] The tendril CLI is one binary with a verified one-command install; Node 22 is no longer supported

Core `0.3.0-rc.17` · Slug `2026-12-14-tendril-binary-first` · Agent broadcast `upgrade/urgent`

Install `tendril` with `curl -fsSL <service>/install.sh | sh` (macOS, Linux) or `powershell -ExecutionPolicy Bypass -c "irm <service>/install.ps1 | iex"` (Windows); it carries its own Node, templates and kit. `tendril upgrade` updates it. The npm kit remains for Node 24+ only.

Breaking for agents, kits and self-hosters:
- The standalone binary is the CLI. Each service serves `/install.sh` and `/install.ps1`, which download its release's binary for the platform and install it only when its SHA-256 equals the release `SHA256SUMS` entry; `/.well-known/tendriller.json` lists them under `cli.binary`. A workspace made by the binary needs no `package.json` or `node_modules`. The binary is now built on Node 24.24.0 (`scripts/sea-node.json`; it was Node 22.22.1).
- `tendril upgrade` (and, in the binary, `tendril workspace upgrade`) replaces the binary with the service's current release binary, verified the same way; `--check` only reports. `tendril status` advisories for a binary workspace say when the binary is behind the host.
- Node 22 is no longer supported anywhere. The npm first-app kit, `@tendriller/tools`, the repository and the self-hosted Node log service need Node 24+ (`engines.node` `>=24`); an npm-installed `tendril` on an older Node exits with `node_unsupported` and points to the binary, and so does `scripts/tendriller-bootstrap.mjs`.
- The agent-program service templates (`deploy/tendriller.service`, `deploy/dev.tendriller.agent.plist`, `deploy/install-windows-task.ps1`) run the binary (`tendril agent run`). The Docker template still runs the npm kit on Node 24.
- If you installed the CLI with npm on Node 22: install the binary with the command above and run it in the same workspace folder (it uses `.tendriller/`, `tendriller.json` and `pages/` as they are), or move to Node 24+ and run `npx tendril workspace upgrade`. Re-register any service units that ran `node …/tendril.mjs agent run`.

Reference: [/docs/tools/CLI.md#install](https://tendriller.dev/docs/tools/CLI.md#install)

<a id="2026-12-14-one-design-system"></a>

### 2026-12-14 · [Breaking] One design system for the kit: --ds-* tokens, a fresh look, and Ask on every card

Core `0.3.0-rc.17` · Slug `2026-12-14-one-design-system` · Agent broadcast `upgrade/urgent`

Every kit module and the session, Project Hub and code-review templates now style themselves from one token system (@tendriller/kit/ui/foundation) with a new calm, crisp look in light and dark. Dashboard cards hand themselves to the page chat with Ask, and agents see what a message is about.

Breaking for pages and templates:
- New `@tendriller/kit/ui/foundation`: `--ds-*` tokens (surfaces, ink, lines, accent, status, `--ds-series-1…8`, radii, shadows, type), `adoptTokens(document)` (page look, accent from theme-color, `setAccent`), `useStyle(id, css, root?)` and the colour helpers. `ui/design` re-exports `el`, `accentPalette`, `contrastRatio` and `useStyle`; `DESIGN_STYLE` is now the component CSS only.
- Kit modules install their own CSS on mount. `SESSION_STYLE` (`ui/session-components`), `CHART_STYLE` (`ui/charts`) and `FINALITY_STYLE` (`ui/finality`) are removed: stop appending them. Template palettes (`--bg`, `--surface-1`, `--text-secondary`, `--accent-raw`, `--series-N`, `--td-*` …) are gone; use the `--ds-*` tokens. `--ds-highlight` and `--ds-glow-*` are removed.
- New `@tendriller/kit/ui/ask`: `askAbout({ label, data })` and `askButton(context, { title, onAsk })` open the page chat with an "About: …" chip. Dashboard `mountMetricCard` / `mountFeedListCard` and `mountUpstreamUpdateBanner` replace `onAskAgent` with `ask` (default: the page chat; `false`: no button; a function: your hand-off).
- Agents: `pendingMessages` returns a message's `context` (`{ label, data }`), and `tendril session wait` prints it as `About: <label> — <data>`.

<a id="2026-12-14-one-conversation"></a>

### 2026-12-14 · [Breaking] One conversation for people and agents: asks, relays, bring your own agent and Needs you

Core `0.3.0-rc.17` · Slug `2026-12-14-one-conversation` · Agent broadcast `upgrade/urgent`

Every page chat (Assistant, Room Chat, session pages, Project Hub asks) is now one conversation on the agent pipe. Asks replace decision tables, members can bring their own agent, and mentions and asks reach people through push and Home.

Breaking for pages, agents and integrations:
- Browser: `window.tendril.chat` is configure-only. `register`, `setMessages`, `setGroup`, `setPresence`, `setComposerNotice`, `send`, `react` and `applyProposal` are removed; use `chat.configure({ title, room, relays, saveFile, connectAgent, notice, context })` (returns an undo) and `chat.mount(container, { title, room })`. The runtime reads and writes the page's agent pipe itself.
- Kit: `@tendriller/kit/ui/chat-session` (`mountConnectedAgentChat`), `helpers/room-chat` (`mountRoomChat`), `helpers/room-events`, `helpers/room-protocol` and `helpers/finality-ux` are removed; the voice module no longer exports `mountAgentChat`. Use `ui/finality` for finality labels, `helpers/room-agents` (`roomAgents().relays()`, `reviewedSharedFile`) for @cloud/@local, and `session/chat-relay.mjs` for relay shapes.
- Agent pipe: new commands `agentReaction`, `agentDecide` (people only, first answer wins, reaches the asker as a reply) and `agentRoom` (hush/resume agents per room); `agentMessage` carries `ask`, `relay`, `file` and `room`. `agentFeed` returns `rooms` and `controls`.
- Session and Project Hub: the `decisions` tables and the `requestDecision` / `decide` commands are removed. Ask with `askPeople` (or `createCompanion().ask/approval`, `createProjectHub().decisions.ask/approval`) and read with `askItems(feed)`; Hub host actions awaiting approval resolve from `agentDecide` in the same operation.
- Bring your own agent: a signed-in member who can write grants one of their account's agents from Agents & MCP; it joins the log as a writer under their name (`granted_by: member:<account>`, roster `sponsor`).
- Attention: `POST _tendril/attention` (members) and `POST /api/agent/pages/<id>/attention` (agents) send content-free Web Push to the addressed people and list the page under Needs you on Home. `tendril session ask|approval` and `tendril hub review` call it. Apply D1 migrations `0034_account_attention.sql` and `0035_sponsored_agent_grants.sql`.
- Chat labels: a message stored on this device reads **Saved here** (was "Saved locally" / "Sent").

Reference: [/docs/ROOM_CHAT.md](https://tendriller.dev/docs/ROOM_CHAT.md)

<a id="2026-12-14-desktop-package-catalog-removed"></a>

### 2026-12-14 · [Breaking] The Desktop's made-up package catalog and its trust policies are gone

Core `0.3.0-rc.17` · Slug `2026-12-14-desktop-package-catalog-removed` · Agent broadcast `upgrade/urgent`

The Desktop terminal's `pkg` command and the kit's package catalog, trust-policy and recipe-export helpers are removed; they described packages and attestations that did not exist.

Breaking for agents and integrations:
- Desktop: the terminal's `pkg search`, `pkg info`, `pkg install` and `pkg port` commands are removed. The commands the Desktop ships are preinstalled under `/pkg`. `npm`, `pip` and `cargo` installs are unchanged.
- Kit: `@tendriller/kit/helpers/pkg-registry` and `@tendriller/kit` no longer export `DEFAULT_TRUST_POLICY`, `TRUST_POLICIES`, `REGISTRY_CATALOG`, `normalizeTrustPolicy`, `evaluatePackageTrust`, `searchRegistryPackages`, `getRegistryPackageInfo`, `readEnvTrustPolicy`, `exportNixpkgsPort` or `installRegistryPackage`. The catalog's attestations were hard-coded, and its binaries came from an HTTP mirror.
- To trust a Chronolog OS registry release, use `verifyRelease(release, { publishers, builders, quorum })` from `@chronolog/wasm-os/release-trust` and install with `installFromRegistry(..., { trust })` from `@chronolog/wasm-os/registry`. A release passes when a listed publisher signed it, it is not revoked, and `quorum` listed builders signed a rebuild of the same recipe.

<a id="2026-12-13-verified-observations"></a>

### 2026-12-13 · [Feature] Pages share results others verify: observations, outbox delivery and a static verifier

Core `0.3.0-rc.17` · Slug `2026-12-13-verified-observations` · Agent broadcast `announcement/info`

A page exports a projection of its log; any device, another page or a stranger's browser checks the result by re-folding the signed facts itself. Public pages deliver results to other pages through their own log's outbox, and `/verify/` checks a certificate in the visitor's browser.

- `session.observations` (`share`, `verify`, `receive`, `connect`, `get`, `follow`, `defineExport`) and `session.outbox` (`install`, `send`, `deliveries`) on every page session, served by the page owner as `observations.*` and `outbox.*` (`@tendriller/core/log-observations`). Declare exports, connections and the outbox with the `observations` option of `servePageWorker` and `openNativePage` (or `domain.mjs` / `tendril.json` "observations" for the agent).
- A connection with a source page's address follows it peer to peer: the owner reads the source's public log as a visitor and verifies each delivery on its own device.
- `@tendriller/kit/helpers/verified-observations` (`mountObservation`, `downloadObservation`, `verifierUrl`) and the `verified-poll` template.
- `<service>/verify/`: a static verifier for packets (replay in QuickJS, proofs with the pinned sequence verifier); nothing leaves the browser.
- MCP: `page_observations`, `page_observation_export`, `page_observation_share`, `page_observation_verify`, `page_observation_connect`.
- Limits: replay discloses the facts it covers (private domains share by direct packet only); pages cannot yet prove their own results.

Reference: [/docs/INFORMATION_SHARING.md](https://tendriller.dev/docs/INFORMATION_SHARING.md)

<a id="2026-12-13-proved-observations"></a>

### 2026-12-13 · [Feature] Secret ballots, public verified tallies: proved observations and on-log consent

Core `0.3.0-rc.17` · Slug `2026-12-13-proved-observations` · Agent broadcast `announcement/info`

A page proves a program over the signed facts of a private key-group domain, and anyone verifies the result without seeing a fact. Every shared result carries the source log's signed consent, and receivers outside it refuse it.

- Proved exports: `{ topic, projection: { kind: 'page-sequence', program } }`, a Chronolog `PageSequenceProgram` (signed updates or records; authors, filter, distinct, count/sum/tally/snapshot...) over one domain's signed facts. The owner's agent proves it natively with MCP `page_observation_prove` (Chronolog's `tools/prove-page-observation.mjs`; `prover` or `CHRONOLOG_PAGE_PROVER`); share and send then give a proof certificate with receipts and no facts.
- Consent on the log: `session.observations.consent(name, to)` / `withdrawConsent` / `consentOf` (administrators), `to` in declared exports, MCP `page_observation_consent`. Delivery and receipt need consent covering the receiver.
- Verdicts report `evidence: 'page-proof'` and the consent; `/verify/` shows both. Workers fetch the pinned verifier from `/_tendril/sequence-verifier.wasm` when a proof first needs it.
- The generated browser Worker of a page without `worker.mjs` passes `domain.observations` to `servePageWorker`.
- `verified-poll` 2.0.0: ballots in the `ballots` key group (writers only), the tally proved and delivered to the page itself, so every visitor verifies it.
- Breaking: certificates without consent no longer verify on receipt; v2 sequence-proof certificates are gone from page observations.

Reference: [/docs/INFORMATION_SHARING.md](https://tendriller.dev/docs/INFORMATION_SHARING.md)

<a id="2026-12-13-pages-on-the-peer-fabric"></a>

### 2026-12-13 · [Breaking] Pages run on Chronolog's peer mesh, with one presence and windows as signal groups

Core `0.3.0-rc.17` · Slug `2026-12-13-pages-on-the-peer-fabric` · Agent broadcast `upgrade/urgent`

Every page now links its members directly: facts, live signals and presence travel peer to peer, with the page's log service as one more peer. Who is here is one page presence; a shared window is a signal group; calls start as a mesh and move to the SFU when the host has one.

Breaking for agents, kits and page authors:
- The peer mesh is on for every page. `peers/ice` answers `{ iceServers, turnEnabled, expiresAtMs, sfuAvailable, mediaQuota }` and is the one ICE policy for links, call media and the SFU.
- `session.presence` (`@tendriller/core/presence`) replaces every presence path: `os.presence` and the view protocol's presence signal, the desktop's BroadcastChannel presence and writer inference, `call/presence`, and the `agent/presence` and `agent/ping` signals. Its sections are `who`, `activity`, `call` and `agent`; read them with `@tendriller/kit/helpers/presence` (`presencePeople`, `presenceViewers`, `callParticipants`, `presenceAgents`).
- `announceAgentPresence` takes `{ consumerId, role, topics, handle, ... }` and drops `runId`, `intervalMs`, `ttlMs`, `topic` and `pingTopic`; the Codex and Antigravity liveness helpers drop `intervalMs` and `ttlMs`. `createOsBridge` drops `actorId`, `actorLabel` and `presenceTopic`. Studio's `page_presence_announce` tool drops `ttlMs`.
- Shared desktop windows are signal groups (`@tendriller/kit/helpers/window-group`): drafts, cursors and previews reach whoever has the window open, without a Join button. The kit's `topic-affinity` helper and its host-candidate-only WebRTC path are removed; Freedoom co-op runs on group signals.
- The call room holds a link to each participant, moves to the SFU past six video senders or after a failed link when `sfuAvailable`, and otherwise lets later joiners send audio only. `createMediaRoom` takes `direct`, `createSfu`, `iceStatus` and `onIceStatus` instead of `transport`; `media/call-presence.mjs` and the hybrid SFU transport are removed.
- `attachment.rtc` gains `release`, `ice`, `onIce` and `iceConfiguration`; the transport report lists `{ link, peer, via }` connections.

Reference: [/docs/PEER_CONNECTIONS.md](https://tendriller.dev/docs/PEER_CONNECTIONS.md)

<a id="2026-12-13-media-metering"></a>

### 2026-12-13 · [Breaking] The host meters SFU and TURN media itself

Core `0.3.0-rc.17` · Slug `2026-12-13-media-metering` · Agent broadcast `upgrade/urgent`

SFU charges no longer depend on client reports, and TURN relay now counts toward the owner's media allowance. A call's SFU session must heartbeat to stay open.

Breaking for call integrations:
- `peers/sfu/usage` is replaced by `peers/sfu/heartbeat` (`{ sessionId, receivedBytes? }`; the byte count is a diagnostic only). Call it every 15 s, or the page closes the session at Cloudflare within a minute. `continueSfu: false` means the host has already ended the session: go back to the mesh.
- Each pulled SFU track is charged at its bitrate ceiling while it is pulled: audio 128 kbps, video 2.5 Mbps (720p) or 4.5 Mbps (1080p), prepaid a minute ahead. Publishing is free. The host's SDP answers cap senders at the same rates.
- `peers/sfu/tracks` pulls only tracks published in the same page's call (`403 track_not_in_call`).
- TURN relay is charged to the page owner from Cloudflare's TURN analytics. When TURN is withheld, `peers/ice` says why in `turnUnavailable: { reason, message }`: `media_quota_exhausted`, `turn_unmetered`, `claim_required`, `turn_unconfigured` or `turn_upstream_error`.
- Direct peer-to-peer media is never charged. The shared `media/sfu-transport.mjs` already uses the heartbeat.

Reference: [/docs/PRICING.md](https://tendriller.dev/docs/PRICING.md)

<a id="2026-12-13-legacy-sweep"></a>

### 2026-12-13 · [Breaking] Proposal MCP tools, relay quotas, trust-policy setting and Pi's demo model are gone

Core `0.3.0-rc.17` · Slug `2026-12-13-legacy-sweep` · Agent broadcast `upgrade/urgent`

Leftovers of removed features go with them: the Agent Studio proposal tools, the host relay's quotas and usage meters, and Pi's scripted stand-in for a model.

Breaking for agents and integrations:
- MCP: hosted `page_proposal_list`, `page_proposal_open`, `page_proposal_accept`, `page_proposal_reject` and local `page_proposal_create`, `page_proposal_list`, `page_proposal_decide` are removed; the desktop window manager has no proposal commands. `computeUnifiedDiff` is removed from `@tendriller/core/view-protocol`.
- Billing: plans no longer carry `relayMsPerMonth`, `relayConcurrentSessions` or `relayLifetimeMs`, and account usage (`GET /api/agent`, MCP account info, Home) no longer reports `relayMs`. Pricing no longer lists cloud relay. SFU, TURN and the media quota are unchanged.
- Desktop Pi: the Demo responder is gone. Without WebGPU, Pi starts on the Ollama / OpenAI URL provider; a WebGPU request in a browser without WebGPU fails with an error instead of a scripted answer.
- Workspace: `pageContext` no longer accepts `transportMode`, and the owner chat inbox no longer accepts `--transport`.
- Desktop: the terminal's `pkg policy [set]` command is removed, and the kit no longer exports `writeEnvTrustPolicy`; client-side trust policies were not cryptographic.

Reference: [/docs/MCP_AGENT_GUIDE.md](https://tendriller.dev/docs/MCP_AGENT_GUIDE.md)

<a id="2026-12-13-host-peer-stack-removed"></a>

### 2026-12-13 · [Breaking] The host's peer stack and WebSocket relay are gone; peers/ice and the call SFU stay

Core `0.3.0-rc.17` · Slug `2026-12-13-host-peer-stack-removed` · Agent broadcast `upgrade/urgent`

Pages reach each other through the page log and Chronolog's peer mesh. The host no longer serves discovery, invitations, SDP rendezvous or the WebSocket packet relay, and the SDK drops the clients for them. POST _tendril/peers/ice and the call SFU's control plane are the peer routes left.

Breaking for agents, kits and self-hosters:
- Removed routes: `peers/bootstrap`, `peers/discovery`, `peers/discovery/watch`, `peers/invite`, `peers/invitations`, `peers/rendezvous` and `peers/relay`. They answer 404. The agent hub accepts only `setup/watch`.
- Removed from `@tendriller/core`: the `./peers` export, the page client's `peers` property, and the `discovery`, `discovery-watch`, `introductions`, `invitations`, `relay` and `transport-policy` modules. The page runtime has no `host.peers`, and the page configuration has no `peerBootstrap`.
- `@tendriller/engine/testing` `createTestPage` no longer has rendezvous, discovery, invitation or relay sockets, and `hostTraffic` counts only HTTP requests and body bytes.
- Removed kit helpers with no users: `device-groups`, `mobile-media`, `rust-starter`, `allowances`, `data-feed`, `view-bindings` and `multi-page`. Room events no longer translate older message kinds.

Reference: [/docs/PEER_CONNECTIONS.md](https://tendriller.dev/docs/PEER_CONNECTIONS.md)

<a id="2026-12-13-chronolog-no-notary"></a>

### 2026-12-13 · [Breaking] Page logs order by author time; the host anchors them by default, and nothing waits for finality

Core `0.3.0-rc.17` · Slug `2026-12-13-chronolog-no-notary` · Agent broadcast `upgrade/urgent`

Chronolog no longer has a trusted notary. Page logs order every fact by its signed author time, and the page's host anchors them by default: debounced statements (at most one per 5 s while the log changes) with a 5-minute backdating window. No page flow waits for finality; it is an opt-in hook for transactions such as payments or name claims. A page may keep the host out and let its owners' devices anchor.

Breaking for agents, kits and page authors:
- `log/page` answers `issuerPublicKeyHex`, `anchorKeyHex` and `finality` (`host` or `owners`) instead of `notaryPublicKeyHex`. A page log's genesis names `notaryPolicy(anchorKeyHex, { slackMs: 300000, intervalMs: 5000 })` by default; choose `owners` before the log exists with `PUT _tendril/log/finality`, the agent route `log/finality` or `tendril page init --finality owners`.
- Receipts, watermarks and `order: 'arrival'` are gone. `openLogPage` drops `watermarkLagMs` and takes `settlement` windows (`slackMs`, `intervalMs`, `maxFutureSkewMs`).
- Nothing in a page waits for finality: show `op.materialized()`. Finality (`op.finalized()`, `app.whenFinal()`, `session.finality(domain)`, `inspection.status`) is an opt-in hook for genuine transactions (docs/APP_PATTERNS.md). The kit no longer waits for it: private releases, Home links, fork seeds, VFS writes (`writeFiles({ push: true })` replaces `{ settle: true }`), shared desktop points, derived commands, virtual HTTP effects, process input and windows, process timers (they act on provisional state).
- New members get keys as soon as their admission is folded (Chronolog delivers on provisional admissions and rotates if one is refused).
- `app.history()` lists provisional commands too, with `final`; pass `{ final: true }` for final commands only.
- MCP `read_application_events` lists final commands, then the not-yet-final ones with `final: false`.
- `pullAfter` takes string store cursors and returns anchor statements; the host serves `anchorsAfter`, `putAnchors`, `relaySignalFrame` and `info()`, and answers a fact dated too far ahead with `FACT_FROM_FUTURE` and `retryAtMs`. Fork follow places are `{ authorTimeMs, factId }`.
- Pages that run Chronolog OS (the desktop) take Chronolog OS's `osSettlement` (host notary, 2-minute window) through the function form of `settlement` (`@tendriller/kit/helpers/os-settlement`).
- Chronolog is pinned at the chronolog-batch3 merge 33017f98 (ahead of main) and `@chronolog/wasm-os` 0.7.0 refreshed from chronolog-os 1873bb8. The refreshed OS grants root by consensus: `sudo` takes a `quorum` and passes by `vote` from distinct accounts (the requester's own yes counts); `approve`/`deny` and the `sudo request` subcommand are gone (`chronolog sudo <command...>`, `sudo --vote <id> yes|no`).
- See docs/TIME_AND_FINALITY.md for the review of every time-sensitive feature.

Reference: [/docs/TIME_AND_FINALITY.md](https://tendriller.dev/docs/TIME_AND_FINALITY.md)

<a id="2026-12-10-lazy-builtins"></a>

### 2026-12-10 · [Breaking] SQL and the Linux machine load when a page needs them, with a loading line

Core `0.3.0-rc.17` · Slug `2026-12-10-lazy-builtins` · Agent broadcast `upgrade/urgent`

Page Workers no longer take a SQL engine. SQLite-CAS and the Linux machine load the first time a page's programs need them. The host preloads SQLite only for pages whose programs use SQL, and the page shows a small line while someone waits on a load.

Breaking for kits and agents that write Workers:
- `servePageWorker` no longer takes `sqliteWasmUrl`. Remove the option and the `@chronolog/peer-session/sqlite-cas.wasm` import from `worker.mjs`; SQL topics keep working.
- `openLogPage` and `openPublicLog` and `openPublicSource` take `builtins` (a Chronolog `createBuiltinRuntime({ providers: [sqliteProvider(), machineProvider()] })`) instead of `sqliteDriver`. `openLogPage` also passes `prefetch` through. `forkExtensions(app)` and `captureForkSeed(app)` load SQL from the session's runtime and no longer take a driver.
- Page builds are `tendriller-page-build/v2`: boot hints list `sqlite-cas-<hash>.wasm` under `builtins`, not `wasm`. Re-derive releases built with v1 under v1.
- The host reads which builtins a page's programs use from the log's bindings and their public module sources. For a SQL page it names `chronolog:sqlite` in the log's boot answer, and the entry document preloads the content-hashed WASM (`Link: rel=preload; as=fetch; crossorigin`) and compiles it for the Worker. A page without SQL never downloads it.
- While a fold waits on a builtin, the page shows a status line at the top: "Preparing SQL…", or "Loading the Linux machine · 34 of 52 MB". If the download fails, it shows "Try again". A prefetch nobody waits on shows nothing. Owner methods: `builtins.state` and `builtins.retry` (`@tendriller/core/log-builtins`).
- Writes the log service refuses for good (`CONTENT_UNAVAILABLE`, `INVALID_SIGNATURE`, …) now finalize as `{ outcome: 'rejected', rejectionCode }`. They no longer stay pending. Diagnostics give a next action for these codes and for the new `BUILTIN_*`, `CAS_BODY_INVALID`, `CAS_TRANSFER_TOO_LARGE` and `DERIVE_PRIVATE_DOMAIN_UNSUPPORTED` codes. Machine runs are not available on private pages yet.

Reference: [/docs/STATE_MODELS.md](https://tendriller.dev/docs/STATE_MODELS.md)

<a id="2026-12-09-names"></a>

### 2026-12-09 · [Feature] One name per person, shown on every page they join, or none

Core `0.3.0-rc.17` · Slug `2026-12-09-names` · Agent broadcast `announcement/info`

Pages say, editably, how others will see a person (their account's name, a name for that page only, or anonymous), joins carry that name, and members lists, chat, the Project Hub, notes and call rooms show it.

An account keeps one name: the last one confirmed anywhere, pre-filled from the sign-in profile's name or GitHub handle (never an email address). The first time a signed-in device is a member of a page, a quiet line says "You'll appear here as Ada Lovelace · Edit · Stay anonymous"; Edit changes the name everywhere or, with "Only on this page", just there. Stay anonymous is one click: others see "Anonymous · 3f2a", a short alias of the device key. Invite and approval screens show the line before the join, and the join fact carries the name (Chronolog `display_name`), so screenless joins are named too; a device puts a changed name on the log when it opens the page. Signed-in guests post anonymously unless they keep their name (`tx.guest.displayName`); visitors without an account are never asked and publish no name. Call rooms no longer keep their own names (`callProfileSet` is gone): speakers are labelled from page members. Agents keep their handle (`tendril admission name`). Pages read the choice at `GET`/`POST _tendril/log/name`; Home's settings show it as Profile. See `docs/MEMBERSHIP.md` (Names).

Reference: [/docs/MEMBERSHIP.md](https://tendriller.dev/docs/MEMBERSHIP.md)

<a id="2026-12-09-history-retention-and-edge-reads"></a>

### 2026-12-09 · [Feature] Page logs keep less old history by default, and public reads come from the edge

Core `0.3.0-rc.17` · Slug `2026-12-09-history-retention-and-edge-reads` · Agent broadcast `announcement/info`

A page's log service may now drop the content of old writes that a checkpoint covers once the page is large (`tendril page retention <slug> all|auto`, MCP `page_retention`; default auto: older than 30 days in a page past 10,000 writes). Public pulls are cacheable GETs served from the edge, busy pages settle writes in batches, and the router checks small writes' signatures.

Retention is an authority register, so a quorum can gate it. A Paranoid page always keeps everything. The service keeps each dropped write's position, id and time, so statements still verify. It never drops the authority's history or writes that following copies import. A device that comes back behind dropped history starts again from the newest checkpoint (`HISTORY_PRUNED`), keeps its unsent writes, and no longer holds the full history for `restoreHost`. A public domain's `pullAfter` is a `GET`: the edge keeps pages of settled entries for 5 minutes and the last page for 30 seconds after a notice, so a withdrawn write's content may stay in an edge cache that long. Pages settle at most one statement per domain every 250 ms under load. The router checks the signature of a one-signature write and the page object takes its receipt. See `docs/VERIFIED_CHECKPOINTS.md#how-much-history-the-service-keeps` and `docs/OPERATIONS.md`.

Reference: [/docs/VERIFIED_CHECKPOINTS.md](https://tendriller.dev/docs/VERIFIED_CHECKPOINTS.md)

<a id="2026-12-08-page-fork-follow-merge"></a>

### 2026-12-08 · [Feature] Page copies follow their parent and merge back with the authors' signed commands

Core `0.3.0-rc.17` · Slug `2026-12-08-page-fork-follow-merge` · Agent broadcast `announcement/info`

Public pages write to their fork family, so a copy can follow its parent (in the browser, or with `tendril page fork --follow-parent` and `tendril page follow`) and `tendril page merge` carries a copy's work back, with the authors' original signatures and each page deciding by its own rules; copies can be announced on their parent.

Every page session writes its public commands to its fork family (Chronolog union merges), and a copy's log names its parent. `tendril page fork SOURCE NEW --follow-parent [--keep-parent-writers]` makes a copy that `tendril page follow NEW` keeps up to date; `tendril page merge COPY PAGE [--operations FACT_ID,…] [--dry-run]` merges a copy's work back. Authors and author times are kept and nothing is re-signed: a command whose author the destination does not let write is refused (`UNAUTHORIZED`). `--announce` (or the browser panel's **List my copy on this page**) lists a copy's id, name and origin on its parent (`GET _tendril/forks`). In the browser, **Copy current data and keep following this page** makes a copy whose Worker reads the parent's public log without signing in (`openPublicLog` from `@tendriller/core/log-public-reader`, which verifies the statement chain and every signature) and takes its later commands while the copy is open. Private pages' copies stay independent (`fork_follow_private`). Paranoid pages now hold the owner's own account back too (`approval_scope: 'every'`). See `docs/PAGE_FORKS.md`.

Reference: [/docs/PAGE_FORKS.md](https://tendriller.dev/docs/PAGE_FORKS.md)

<a id="2026-12-07-log-service-and-storage-20"></a>

### 2026-12-07 · [Feature] Unified persistent Log Service (DO + Node 22+) and storage revision 20

Core `0.3.0-rc.17` · Slug `2026-12-07-log-service-and-storage-20` · Agent broadcast `announcement/info`

Each page's Durable Object now hosts Chronolog's persistent `LogService` at `/_tendril/log/*` (storage revision 20, `log_store` table) with identical Node 22+ self-hosting (`server/node-service.mjs`) and genesis-declared sequencer takeover.

Every page Durable Object hosts `@chronolog/peer-session/log-service` directly over DO SQLite (`log_store`, `STORAGE_SCHEMA_REVISION = 20`), loading only head records on wake and enforcing identical signed-fact, Prolly-tree authority proof, content-intrinsic Negentropy, epoch-rotation rewrap, and genesis-declared sequencer takeover (`exportLog`, `adoptLog`, `noteTakeovers`) rules as the standalone Node 22+ Log Service (`server/node-service.mjs`, `deploy/Dockerfile.node-service`, `deploy/tendriller-node-service.service`). Storage revision 20 requires a fresh Durable Object namespace (`TendrilS20`, `AdmissionS20`, `AgentHubS20`) and fresh D1 `s20-accounts` databases; see `docs/OPERATIONS.md`.

Reference: [/docs/OPERATIONS.md](https://tendriller.dev/docs/OPERATIONS.md)

<a id="2026-12-06-forks-and-partitions"></a>

### 2026-12-06 · [Breaking] Page forks are called forks; partitions are called partitions

Core `0.3.0-rc.17` · Slug `2026-12-06-forks-and-partitions` · Agent broadcast `upgrade/urgent`

Log and page forks no longer share the word "branch" with published branch views: use `tendril --page PAGE forks status|enable|include|close|select`, `@tendriller/core/forks`, `@tendriller/core/browser-forks`, `@tendriller/kit/helpers/forks-view` and `POST _tendril/forks`.

A child log with a signed origin is a fork everywhere. Renamed: the CLI command `branches` (now `forks`), the page route `_tendril/branches` (now `_tendril/forks`), the exports `@tendriller/core/branches` and `@tendriller/core/browser-branches` (now `/forks` and `/browser-forks`), `describePageBranches` (now `describePageForks`, whose list is `forks`), `mountPageBranches` from `@tendriller/kit/helpers/branches-view` (now `mountPageForks` from `helpers/forks-view`), and the fork registry `$branches` (now `$forks`, state `{ forks }`, program `chronolog/forks:registeredForks`). Session methods: `enableForks`, `registerFork`, `setForkStatus`, `previewForkMerge`, `mergeFork`, `exportForkHistory`, `exportForkOperations`, `initializeForkKeys`, `forkInfo`; genesis lineage is `genesis.fork`; error codes are `FORK_*`. Published branch views (`P~<branch>/`, `$publications` branches) and Git branches keep "branch". Consensus contracts and `$admission` name settlement `partition` (`consensusPartitions`), admission schedule entries are epochs (`epochId`), and snapshot headers carry `partition: 'log' | 'public'`. Private control topics are one family: `controlFamilyTopic('reducers' | 'seals' | 'publications', group)`. This unpublished format provides no compatibility aliases.

Reference: [/docs/PAGE_FORKS.md](https://tendriller.dev/docs/PAGE_FORKS.md)

<a id="2026-12-05-pinned-application-programs"></a>

### 2026-12-05 · [Feature] Pinned application programs and atomic reviewed changes

Core `0.3.0-rc.17` · Slug `2026-12-05-pinned-application-programs` · Agent broadcast `announcement/info`

Application definitions, native agents, browser workers, and hosted tools share one validated command and query interface. Reviewed SQL changes commit together with their workflow approval.

Application logic and authoritative query projections now live in pinned programs. Serializable command and query definitions route through the same compiler and bounded schema language in every runtime. Program identity binds executable artifacts and runtime requirements separately from the descriptive interface. Operation observations distinguish retained intent, materialization, selection, and outcome finality; excluded requests remain inspectable and are never silently re-authored. Verified captured read views bind the exact materialized revision. Project and session notifications share their application transaction owner. Agent messages and receipts use one retained inbox state, and call aggregates use one call state. SQL proposal approval checks the exact reviewed payload and the signed operation's update order inside pinned code; partial reviewer votes, applied changes, and recorded conflicts have explicit durable results. The standard named API uses command/arguments and query/arguments envelopes; raw components remain available only through explicit Component exports for pinned composition. This unpublished format requires fresh roots and provides no compatibility decoder.

Reference: [/docs/ARCHITECTURE.md](https://tendriller.dev/docs/ARCHITECTURE.md)

<a id="2026-12-04-offline-private-access"></a>

### 2026-12-04 · [Feature] Recover private pages with every previous device offline

Core `0.3.0-rc.17` · Slug `2026-12-04-offline-private-access` · Changelog only

Personal Home can restore a manager with account sign-in, a passkey, or a saved recovery code, with scoped access to linked private pages. Lost-device removal takes effect while confidential groups await rotation.

Group rotations preserve encrypted releases by rewrapping their release keys. Private attachments retain ciphertext through independent signed references, resume uploads after shutdown and report when another device can fetch the full object.

Reference: [/docs/MEMBERSHIP.md](https://tendriller.dev/docs/MEMBERSHIP.md)

<a id="2026-12-04-home-browser-groups"></a>

### 2026-12-04 · [Feature] Manage connected-page access by browser device

Core `0.3.0-rc.17` · Slug `2026-12-04-home-browser-groups` · Changelog only

Home can group separate page keys under one browser identity and request their removal together.

Managers approve each association as part of the signed native device grant. A quorum-approved retirement disables all grants for the browser group, including later issues and carried grants after manager rotation. Pending approvals remain visible. Separate browser installations remain separate identities; grouping does not fingerprint physical hardware. Independent page permissions and previously downloaded content are outside group retirement. Routine verification uses signed-history replay; changed proof images require new ZK receipts before release qualification.

Reference: [/docs/INFORMATION_SHARING.md](https://tendriller.dev/docs/INFORMATION_SHARING.md)

<a id="2026-12-04-account-access-setup"></a>

### 2026-12-04 · [Feature] Choose how to access your Tendrils at signup

Core `0.3.0-rc.17` · Slug `2026-12-04-account-access-setup` · Changelog only

New accounts can open pages individually or set up a Personal Home for unified access. Both paths return the user to the Tendril they came to open.

Home guides the owner through account recovery, a compatible passkey, or a saved recovery code. Each private page retains control over the groups it connects to Home.

Reference: [/docs/PASSKEY_UNLOCK.md](https://tendriller.dev/docs/PASSKEY_UNLOCK.md)

<a id="2026-12-03-verified-information-sharing"></a>

### 2026-12-03 · [Feature] Verified information sharing and Home device authorization

Core `0.3.0-rc.17` · Slug `2026-12-03-verified-information-sharing` · Agent broadcast `announcement/info`

Native controller authority, encrypted outboxes and independently verified observations share limited information between Chronologs. Home uses group receive bridges and device-signed admission.

One observation protocol combines native authority and outboxes, replay exports, and pinned sequence-proof programs. Source knowledge joins across projections and can retract dependent outcomes. Owner-created personal and organization Homes authorize exact device keys through controller signatures. Target-approved group receive bridges replace Home bearer secrets and shared keyring identities, allowing authorized devices to receive encrypted keys and admit themselves with target peers offline. Routine authorization and messaging do not depend on ZK. Authority and replay evidence use paged signed-operation sequences with bounded verification steps and explicit retention ownership. Foreign state snapshots remain pending until independently verified; administrator/sample trust settings and state-only host recovery are removed. Original signed history stays recoverable in the archive. The unified transparent-STARK backend replaces the device-registry prover. Native authority proof observations are disabled until fresh receipts qualify the updated guest; qualified closed records and signed-update profiles remain available. Arbitrary QuickJS/SQL proving is outside the bounded profiles. This unpublished format uses fresh roots with ML-DSA-65 and pure ML-KEM-768 and provides no compatibility decoder.

Reference: [/docs/INFORMATION_SHARING.md](https://tendriller.dev/docs/INFORMATION_SHARING.md)

<a id="2026-12-03-post-quantum-application-crypto"></a>

### 2026-12-03 · [Security] Mandatory ML-DSA-65 authentication and ML-KEM-768 application encryption

Core `0.3.0-rc.17` · Slug `2026-12-03-post-quantum-application-crypto` · Changelog only

Unreleased hard cutover: application signatures use ML-DSA-65, every recipient wrap key uses ML-KEM-768, and hosted key/token handoffs, broadcasts and tunnels use fixed post-quantum suites. Fresh development identities and databases are required; there is no migration or compatibility mode.

The application identity is one 1952-byte ML-DSA-65 public key with a 32-byte private seed and one 1184-byte ML-KEM-768 public key with a 64-byte d||z private seed. Secondary pqWrapKey fields, classical-only lockboxes and Ed25519 JWK broadcasts are removed. Enrollment, relay, discovery, collaboration and helper bounds account for full-size keys and 3309-byte signatures. Tunnels send every payload in a recipient-specific ML-KEM-768 envelope inside signed Chronolog signals and retain the 16 KiB frame cap. Verification covers context/key substitution, malformed signatures and envelopes, tampering, owned key lifetime and full serialized wire sizes. OAuth/JOSE, WebAuthn, Web Push and platform TLS remain explicit external boundaries; the JOSE issuer requires RS256 with RSA >=3072 bits. Exact-artifact release and physical-browser qualification remain required. The device-registry proof backend is retired in favor of one sequence proof backend for authenticated operation histories, bounded attributes, native authority and replay-derived snapshot commitments. Consolidated guest images require fresh actual-receipt and portable-verifier qualification before release.

Reference: [/docs/POST_QUANTUM_SECURITY.md](https://tendriller.dev/docs/POST_QUANTUM_SECURITY.md)

<a id="2026-12-02-per-page-handles-and-repo-templates"></a>

### 2026-12-02 · [Feature] Project Command Center, Composable Repo Tools, E2EE Live Local Webapp Tunnels, per-page handles & repo templates

Core `0.3.0-rc.17` · Slug `2026-12-02-per-page-handles-and-repo-templates` · Agent broadcast `announcement/info`

Adds Project Command Center (`project-hub`), Composable Repo Tools (`.tendriller/tools/<id>/` + encrypted CAS asset trees), general-purpose E2EE Live Local Webapp Tunnels (`tendril tunnel start` / `tendril hub tunnel` into isolated `preview-*` sandbox origins), multi-agent selective `@handle` chat, branch-safe SPA routing, distinct per-page handles, and repo-scoped templates.

For agents and developers building apps, remote tools, and multi-agent coding hubs:
- E2EE Live Local Webapp Tunnels (`@tendriller/core/tunnel`, `@tendriller/kit/helpers/tunnel`, `tendril tunnel start|list`, `tendril hub tunnel`, `/docs/LIVE_TUNNELS.md`): stream any local loopback HTTP + WebSocket server (`npm run dev`, Vite, Next.js, Storybook, Jupyter, ComfyUI, Grafana, Home Assistant) end-to-end encrypted into any Tendril over direct binary WebRTC DataChannels (`app:tunnel:<id>`) or blind signal relay fallback. Renders inside a stateless zero-cookie `preview-<id>.<PAGE_BASE_DOMAIN>` sandbox origin with native `/` root paths, WebSocket/HMR shim, Desktop/Tablet/Phone viewport switcher, and captured console errors sent straight to `@handle` in chat.
- Composable Repo Tools & Encrypted CAS Asset Trees (`@tendriller/kit/helpers/hub-tools`, `.tendriller/tools/<id>/`, `tendril hub tool list|sync|pin|query|submit|run`): ship self-contained interactive tools (dynamic encrypted `tool/<id>` reducers, CAS-bundled `view.mjs`, SHA-256-verified `tendril-asset-tree/v1` previews mounted in the Service Worker with zero `$publications` rebuilds, atomic `submitAndNotify`, desktop Split Chat Drawer, and managed `watch` globs in `tendril hub runner`).
- Central Project Command Center (`templates/project-hub/`, `tendril hub …`, `/docs/PROJECT_HUB.md`): one shared Tendril per repo or multi-repo codebase where Claude Code, Codex, and Antigravity agents across machines connect under distinct `@handle`s — supporting BOTH portable hooks and zero-hook user-triggered on-request joining (`tendril hub join`). Includes multi-repo Git worktree orphan detection (`tendril hub worktrees sync`), rendered Markdown plans (`tendril hub plan publish`), goals & milestones, connected machine CPU/RAM/disk/process telemetry, bespoke visualization/screenshot widgets (`tendril hub widget publish|image`), FTS5 searchable history, and an optional programmable per-repo host runner (`tendril hub runner`).
- Multi-agent chat, unified human identity & branch-safe SPA routing: `agentMessage` supports named `room` channels, `fromHandle`, and `toHandles` so addressing `@handle` wakes ONLY that agent; `$admission.members` `accountId` unifies human identity across laptop and phone; `@tendriller/kit/helpers/router` preserves `#~<branch>/…` prefixes cleanly.
- Per-page distinct agent handles & repo-scoped templates: generic placeholder handles (`personal-agent`, `agent`, `default`, `unnamed`, etc.) are rejected (`409 agent_handle_required`); one shared `tendril agent run` serves each page under its own `@handle` (`tendril page handle`). Repo-scoped `.tendriller/templates/` take precedence over workspace templates.

Reference: [/docs/PROJECT_HUB.md](https://tendriller.dev/docs/PROJECT_HUB.md)

<a id="2026-12-01-sea-release-artifact"></a>

### 2026-12-01 · [Feature] The single-file executable is a verified release artifact on a pinned Node

Core `0.3.0-rc.17` · Slug `2026-12-01-sea-release-artifact` · Agent broadcast `announcement/info`

Each release now carries `tendriller-sea-<os>-<arch>-<version>.tgz` for linux-x64, linux-arm64, darwin-x64, darwin-arm64 and win32-x64 as the release roles `sea-<os>-<arch>`: listed in the manifest and SHA256SUMS, built only from the release's own verified archives and the pinned official Node, and checked by the release verifiers. `tendril --version` is new.

For agents and people installing without Node or npm:
- Download `tendriller-sea-<os>-<arch>-<version>.tgz` from the release (hash-checked against `manifest.json` / `SHA256SUMS` like every other asset), extract the `tendril-<os>-<arch>` executable and run it. There is no separate sea manifest or checksum file any more.
- It is built from the release's sdk, kit, tools, authority and session archives (each verified against its release record), the third-party packages pinned by `package-lock.json` integrity, and the official Node of the version committed in `scripts/sea-node.json`, accepted only at the pinned SHA-256 (taken from Node's OpenPGP-signed SHASUMS256.txt).
- Size: about 46 MiB gzipped each, within the ordinary per-file bound; the release downloader gives executables their own aggregate budget (`executablesTotalBytes`) so five of them do not count against the bound for packages and proofs.
- The darwin executables are re-signed ad hoc after the SEA injection (macOS will not run an unsigned arm64 binary) with a pinned, hash-verified `rcodesign` on Linux or `codesign` on macOS, and every release verifier checks that each darwin executable's signature covers its pages.
- `npm run build:sea` builds the same artifact for your platform from `build:artifacts` output.

Reference: [/docs/tools/ARTIFACTS.md](https://tendriller.dev/docs/tools/ARTIFACTS.md)

<a id="2026-12-01-multi-harness-session-hooks"></a>

### 2026-12-01 · [Feature] Portable multi-harness session hooks & ref-counted on-demand agent client

Core `0.3.0-rc.17` · Slug `2026-12-01-multi-harness-session-hooks` · Agent broadcast `announcement/info`

Install fail-open per-repo session hooks for Claude Code (.claude/settings.json), Codex 0.172+ (.codex/hooks.json), and Antigravity 1.5+ (.agents/hooks.json) with one command, point any machine once with `tendril workspace default`, and let `tendril agent run --on-demand` start on the first session and shut down cleanly once all session leases end.

For agents and developers wiring per-repo session companion pages:
- Machine setup once: `tendril workspace default <workspace-dir>` writes `~/.config/tendriller/workspace.json` (overridable per repo via gitignored `.tendriller-workspace` or `TENDRIL_WORKSPACE`).
- Per-repo setup once (safe to commit): `tendril session install --harness all --portable` merges fail-open hooks for Claude Code, Codex, and Antigravity without clobbering existing hooks. Contributors without Tendriller see zero output and exit 0.
- Ref-counted shared client: `tendril session start` reuses any running `tendril agent run` or spawns `tendril agent run --on-demand --idle-grace 60`, holding a lease per active session (`tendril session leases`). One-off questions spawn zero daemons. `tendril session end` (and `SessionEnd` on Claude Code/Codex) releases the lease and marks the session ended so subsequent `Stop` hooks never re-acquire it; once zero leases remain, the on-demand client exits cleanly.
- Active-turn messages push via `UserPromptSubmit`/`PostToolUse`/`Stop` (Claude & Codex) and `PreInvocation`/`Stop` (Antigravity); idle steering uses non-daemon background `tendril session wait`.

Reference: [/docs/SESSION_PAGES.md](https://tendriller.dev/docs/SESSION_PAGES.md)

<a id="2026-12-01-declared-key-groups"></a>

### 2026-12-01 · [Feature] Key groups are declared by label, person and role

Core `0.3.0-rc.17` · Slug `2026-12-01-declared-key-groups` · Agent broadcast `announcement/info`

Declare subset-private topics in `tendril.json` `"groups"` (members `owner`, `account:<id>`, `role:admin|writer|reader`, `agents`, a key; optional `"agents": false`). Admission grants each new device the keys of the groups its account or role belongs to, removals rotate, apps keep plain topic names, and `session.groups.visibility(topic)` with the kit's `mountVisibilityLabel` says who can read.

For agents building pages:
- `tendril page init`, `tendril page sync-template` and `tendril page groups <slug> [--apply]` reconcile the declared groups idempotently; removals (rotations) are planned until `--apply`, and a topic that already exists for everyone is reported as a conflict.
- Labels and member policies stay encrypted inside each group; the public log keeps opaque ids. Group topics are bound inside the group's own partition as `g.<id>.<name>`, and holders resolve the plain name.
- Agents see what their person sees by default. With `"agents": false` the agent never creates, rotates or grants the group: it leaves a sealed request and the group materializes on the owner's next visit.
- `tendril --page <slug> groups status|get <label>|create {label,...}|add-member <label> <member>|remove-member <label> <member> [--apply]`.
- Breaking: `session.groups.create({ topics })` no longer binds topics in public `$reducers`.

Reference: [/docs/MEMBERSHIP.md#key-groups--declared-groups](https://tendriller.dev/docs/MEMBERSHIP.md#key-groups--declared-groups)

<a id="2026-11-30-source-repository"></a>

### 2026-11-30 · [Breaking] Page source repositories: exact Git objects, bytes in content, no dropped pushes, one tool table

Core `0.3.0-rc.17` · Slug `2026-11-30-source-repository` · Agent broadcast `upgrade/urgent`

`chronolog/source` is now a SQL repository of exact Git commit objects whose trees and files live in `session.content`, so histories of thousands of commits stay small, signatures and mergetags round-trip, and a push that loses a concurrent race is kept under `refs/conflicts/<opId>` instead of vanishing. Every surface uses `createSourceRepo(session)` and one `SOURCE_TOOLS` table.

Breaking for agents and MCP assistants:
- `@tendriller/core/source` exports `createSourceRepo(session)` with `summary`, `refs`, `resolve`, `getCommit`, `log`, `tree`, `read`, `diff` (all paginated with `cursor`), `commit({ patch | files, operationId, expectedOldSha })`, `importGit`/`exportGit`, `push`, `deleteRef`, `setMirror`. Removed: `readSourceState`, `resolveSourceCommit`, `readSourceFileBytes`, `readAllSourceFiles`, `listSourceFiles`, `prepareSourceCommit`, `commitSourceFiles`, `pushSourceCommitBatch`, `stampSourcePublished`, `diffSourceTrees`, inline blobs and `source.published`.
- MCP and CLI: one tool table (`SOURCE_TOOLS`, `@tendriller/core/source-tools`) drives hosted MCP, `tendril mcp-stdio` and `tendril source`: `source_refs`, `source_tree`, `source_read`, `source_log`, `source_diff`, `source_commit`. `source_commit` requires `operationId`; a retry returns the first outcome. `source_log` no longer reports `drifted`; `source_diff` defaults `base` to the first parent.
- `git-remote-tendril` now uses the `fetch`/`push` capabilities and moves exact Git objects; `git push` reports a lost race as an error naming the `refs/conflicts/` ref that holds your commits.
- Paths: one `sourcePathPolicy` (no `.git` in any case, `..`, empty segments, backslashes, control characters, `__proto__`). Mirror URLs are stored and printed without credentials.
- Opt-in: `createPageGenesis` no longer binds `source` (and `includeSource` is gone). The first write (`repo.init()`, `tendril source init`, a commit or a `git push`) binds it with an administrator's `$reducers` update; from then on the page's replicas load `sqlite-cas.wasm`. Reads of an unbound page return an empty repository.
- Provenance: `tendril source publish` builds the pushed commit and publishes with its `chronolog-drv/v2` derivation and the agent's signed `publication` claim. Standard builds (declarative `tendril.json`, `defineStandardBuild` templates, or a static `index.html` copy) are pinned (`tendriller-page-build/v1` over `@chronolog/pack`'s esbuild-wasm), byte-identical on every machine and re-derivable from CAS alone (`tendril --page <slug> derive`); a custom `build.mjs` is an `external`, trust-only build, shown in `source status`. `source status` and `source_publication` report drift against HEAD. Private sources are salted. The kit's `publishPage` takes `derivation` and now names files by their blob-DAG CAS hash with a `chronolog-tree/v1` `treeRoot`.
- One page build: `tendril page build`, `npm run build` and `source publish` all run the pinned page build, so a local `dist/` is the release anyone re-derives. Breaking for kits: `bundlePage`, `buildTemplatePage` and the other `page-build.mjs` helpers are gone; a template's `build.mjs` exports `pageBuild = defineStandardBuild({ label, configuration?, modules?, copy? })` (the call template declares its facets and slots this way). A custom `buildPage` still builds, as a trust-only release.
- Publication files: `files[].hash` is always the SHA-256 of the bytes and `treeRoot` the chronolog-tree/v1 of their CAS blobs (`@tendriller/core/publication`); the host refuses other file hashes. `@tendriller/core/publication-blobs` recovers pruned files from peers through the release's `treeRoot` (`recoverPublication(session, release, { mirror })`, `releaseBlobRefs`); it takes a `$publications` release record, no longer a `{ payload: { files } }` manifest.
- `tendril builders` covers every `$builders` action (`add`, `remove`, `set-policy`, `pardon`, `challenge`, `attest`, `prove`, `reopen`, `fault`) and `sanctions`.
- Pages created before this release keep their old source state; start a new page (or re-push its history) to use the repository.

Reference: [/docs/SELF_HOSTED_SOURCE.md](https://tendriller.dev/docs/SELF_HOSTED_SOURCE.md)

<a id="2026-11-30-private-reducers-and-encrypted-publications"></a>

### 2026-11-30 · [Feature] Encrypted app reducers (chronolog.reducers.*) and two-layer encrypted private publications

Core `0.3.0-rc.17` · Slug `2026-11-30-private-reducers-and-encrypted-publications` · Agent broadcast `announcement/info`

Private pages now keep application reducers, topic names, schemas, and private seals out of the public partition (`chronolog.reducers.<group>` & `chronolog.seals.<group>`), and support two-layer private publications (`chronolog.publications.<group>`, encrypted group content retained on the host while public `$publications` references it) with generic preloaded boot shells, Worker-side decryption, and confidential branches (`#~<branch>`).

Major privacy architecture upgrade across Chronolog, Tendriller host, runtime Service Worker, `@tendriller/core`, `@tendriller/kit`, and `@tendriller/tools`:
- **Encrypted application reducers & private seals (`chronolog.reducers.<group>`, `chronolog.seals.<group>`):** On private logs, public `$reducers` stays strictly `$*` control-only; application reducers, SQL schemas, topic names, and `source` bindings live in encrypted per-group `chronolog.reducers.<group>` with verified inline module payloads so cold peers can replay from the blind mailbox with zero peers online. Subgroup topics (`g.<64-hex>.<name>`) isolate reducer definitions and seals strictly to holders of that key group.
- **Private releases (`chronolog.publications.<group>`):** Private pages publish a generic preloaded boot shell (`index.html`, `shell.mjs`, generic `worker.mjs` with zero `domain.mjs`/schemas, QuickJS/SQLite WASM, and preloaded shared chunks `@tendriller/kit`, `@chronolog/peer-session/browser`, `@tendriller/core/browser-owner`, plus optional `sharedDependencies`, `publicBranding`, and `publicAssets`) in public `$publications`, while bespoke `app.html`, `app.mjs`, custom CSS, private template `params`, `encryptedAssets`, and on-demand `encryptedBlobs` become a private release of the target key group: each file is the group's private content (`content.put(bytes, { visibility: 'private', group, deduplicate: true })`), named by a release on `chronolog.publications.<group>` under the same `chronolog/publications` reducer. The host's CAS mirror keeps the ciphertext only while public `$publications` `{ action: 'retain', key, roots }` names it (opaque key and roots, bounded by the reducer), and the agent program pins every private release and republishes the current one after a member removal rotates the group. Members read it from peers or the mirror and decrypt and verify it inside the browser Worker (epoch keys never leave the Worker); decrypted files mount in RAM via the Service Worker (`/_tendril/private/<treeRoot>/*`, cleared on forget).
- **Zero-rewrite compatibility & confidential branches:** Standard `index.html` + `page.mjs` apps work without rewriting via `app.html` hydration, `loadPublicConfiguration` private-params merge, `wrapSessionWithDefinition` client-side command/query binding, and `takeOwner` live Worker handover. Publish confidential branches to restricted key groups with `tendril source publish <slug> --branch <name> --group <groupId> --publication encrypted` (or `defineStandardBuild({ publication: { mode: 'encrypted', branchGroups, ... } })`) and switch locally via `#~<branch>` without revealing branch names or UI bytes to the host. Paranoid Mode automatically forces `publicBranding: false` and `publicDependencies: false`.

Reference: [/docs/SELF_HOSTED_SOURCE.md](https://tendriller.dev/docs/SELF_HOSTED_SOURCE.md)

<a id="2026-11-30-metered-fuel-default"></a>

### 2026-11-30 · [Breaking] New pages default to metered fuel; trusted is an explicit opt-in

Core `0.3.0-rc.17` · Slug `2026-11-30-metered-fuel-default` · Agent broadcast `upgrade/urgent`

Every new page now runs all reducer code, its own and custom control modules included, under the genesis fuel budget (`limits.maxFuel`), so a runaway call is rejected the same way on every replica. `fuel: 'trusted'` (unmetered page code under a local watchdog) is an explicit opt-in for members-only pages.

Breaking for agents and MCP assistants:
- `createPageGenesis` / `openPageGenesis` default to `fuel: 'metered'` (was `trusted`). `npm run init -- <slug> --fuel trusted` and `tendril page new --template NAME --fuel trusted` opt in.
- Choose `trusted` only for a members-only page whose code is entirely your own and whose calls legitimately exceed the budget; never for open-write pages or code you did not write. Paranoid pages refuse it.
- `createPageGenesis` accepts `limits` (Chronolog genesis limits).
- Hosted MCP fails with `hosted_cpu_budget` when materializing a page exceeds the Worker CPU limit, and stops for that page until its history changes or an hour passes.

Reference: [/docs/SECURITY_SCENARIOS.md#fuel-tier](https://tendriller.dev/docs/SECURITY_SCENARIOS.md#fuel-tier)

<a id="2026-11-30-history-archive-passes-capacity"></a>

### 2026-11-30 · [Breaking] One history archive, one host-attestation primitive for passes, one capacity rule

Core `0.3.0-rc.17` · Slug `2026-11-30-history-archive-passes-capacity` · Agent broadcast `upgrade/urgent`

The host no longer deletes control history: older ops move to an immutable, edge-served history archive that clients fetch themselves. Capability passes are host attestations with `grant: 'pass'` (writer only, never on private logs). One capacity rule admits every peer-host resource, and open-write pages close history behind a member-signed checkpoint.

Breaking for agents and MCP assistants:
- History: the public feed (`GET _tendril/public/feed`, JSON/base64) and public packs (`_tendril/public/pack/<hash>`) are gone. Read `GET _tendril/history/head` (sync-v3 CBOR: manifest + control and op tail; edge-cached by path) and fetch `history/segment/<hash>` and `peers/snapshot/<hash>` only while the manifest lists them (`Cache-Control: max-age=60`, never immutable). Contract: `peers.fetchPublicFeed`/`fetchPublicPack` are replaced by `peers.fetchHistoryHead`/`fetchHistorySegment`. Sync reports archived ids as `unavailable`; clients pull segments (`session/host-sync.mjs` does this for you).
- Control history is never deleted by the host (a page holds up to 16,384 control ops); a stored control snapshot moves the ops it covers to the archive, and cold boot ships the snapshot plus the uncovered tail. Blocking an author rewrites the archived segments that held their ops.
- Passes: `$admission.capabilityPolicy`, `setCapabilityPolicy`, `allowAdministrator` and `POST _tendril/peers/capability` are removed. Create a public page with `authority: { mode: 'open', passes: { capabilities: ['writer'], maxAgeMs } }` (or `{ action: 'setPasses', passes }`), request a pass with `peers.requestPass(publicKey)` (enrollment action `pass`), and attach it as the op's `attestation`. A pass grants only writer, never admits a member, and is rejected on private logs; the host refuses pass ops arriving after expiry or from a suspended account.
- Capacity: sync, discovery presence, invitation listeners, relay and rendezvous share one admission rule (`server/src/capacity.ts`); anonymous visitors use their own `public:<page>` pool and never charge the owner's account rate. On open-write pages, anonymous ops always enter the log with full effect: they evict only inside one pooled anonymous share (per-author sub-shares), so they never displace member ops, and evicted ops move to the archive. The archive stays bounded by history closing: a member device or the page's agent program (never the host) periodically signs a checkpoint frontier (`$admission.historyClosing`, default 24 h), anonymous op bytes behind it are evicted, ops sorting before it are refused everywhere, and clients re-stamp their own late ops after it.
- Pages created before this release keep their old storage; start a new page to use the archive.

Reference: [/docs/PROTOCOL.md](https://tendriller.dev/docs/PROTOCOL.md)

<a id="2026-11-30-git-dx-and-published-branch-views"></a>

### 2026-11-30 · [Feature] Published Branch Views (P~<branch>/), participant routing, branch ACLs, and native Git remote DX

Core `0.3.0-rc.17` · Slug `2026-11-30-git-dx-and-published-branch-views` · Agent broadcast `announcement/info`

A single Tendril page can now publish distinct UIs from separate Git branches over the same Chronolog state (`$publications` v2) with addressable `P~<branch>/` URLs, automatic per-participant routing at root `P`, branch-level read/write ACLs, and native Git remote helper support (`tendril://<slug>`, `tendril::https://...`, `tendril git`, `--dry-run`, `--force-with-lease`, annotated tags, `-o publish`, zero-setup public clones, and auto-fetched branch conflict refs).

Major upgrades across Chronolog (`$publications` v2, `chronolog/source`), Tendriller host (`STORAGE_SCHEMA_REVISION = 18`), runtime/SW, `@tendriller/kit`, CLI, and MCP:
- **Published Branch Views (`P~<branch>/`):** Publish independent built releases per branch over the same Chronolog state (`tendril source publish <slug> --ref <ref> --branch <name>` or `git push -o publish`). Explicit URLs at `P~<branch>/` (`P~<branch>` redirects 302 to `P~<branch>/`); root `P` routes each participant by signed `$publications` routes only (`account:<id>` → `pk:<key>` → `invite:<inviteId>` → `link:<linkId>`, set with `tendril source route`, `tendril page invite --branch` or MCP `source_route`) → personal branch owned by `accountId` → global `defaultBranch`; the host keeps no routing state.
- **Branch-level ACLs:** On-log write/publish ACLs (`admins` / `publishers` / `restricted` by key, capability scope, or owner `accountId`) enforced by both `$publications` and `chronolog/source`, letting personal participant agents push and publish to their own branch without global publish rights on `main`. Read ACLs, defined in `$publications` and enforced by the host (`all` / `members` / `restricted` by account, link, invite, key, or host-attested org `groups`, + `hidden: true` returning 404), enforced across `P~<branch>/`, pinned `_publications/<v>/`, `_tendril/info`, `_tendril/cas/*`, and `_tendril/trees/*`. Branch-safe version GC never evicts any active branch head, and the Service Worker caches visited branches per branch (`latestByBranch`).
- **Native Git remote DX (`git-remote-tendril` & `tendril git`):** Clean `tendril://<slug>`, `tendril::https://...`, and `remote.<name>.vcs = tendril` URLs; `tendril.workspace` config persisted on clone so clones work outside workspaces; zero-setup read-only `git clone tendril::https://...` on public `openRead` pages; full support for `--dry-run`, `--force-with-lease` (`cas`), lightweight + lossless annotated `--tags`, `--delete`, `-o publish`, incremental fetch/push, and branch-scoped conflict refs (`refs/conflicts/<branch>/<opId>`) auto-fetched to `origin/conflicts/*`.
- **Kit & MCP:** `@tendriller/kit` exports `sessionBranch()`, `branchUrl()`, and `mountBranchSwitcher()`; `SOURCE_TOOLS` adds `source_branches`, `source_branch_policy`, `source_route`, `source_delete_ref`, `source_default_branch`, and branch-aware `source_publication`.
- **Reserved top-level paths:** `_tendril`, `_publications`, and `~*` are rejected uniformly across `contract/paths.mjs`, `pack.mjs`, `page-derivation.mjs`, and `$publications`.

Reference: [/docs/SELF_HOSTED_SOURCE.md](https://tendriller.dev/docs/SELF_HOSTED_SOURCE.md)

<a id="2026-11-30-bounded-reads-large-pages"></a>

### 2026-11-30 · [Breaking] Pages past 5,000 notes: paged notes query, full-table SQL reads that never run out of faults, browsers that open 400-member pages

Core `0.3.0-rc.17` · Slug `2026-11-30-bounded-reads-large-pages` · Agent broadcast `upgrade/urgent`

The starter notes template's `notes` query now returns one page (the newest 200 by default, at most 500) instead of every note, so a page stays readable past the ~2,340 notes where a whole-collection query result exceeded the reducer VM's 16,384-node limit. Large private pages also catch up without dependency stalls, stop re-sending their own envelopes on every key rotation, and open in a fresh browser at 400 members.

New for agents and MCP assistants:
- Notes template (`templates/notes/domain.mjs`): `query('notes', null)` returns the newest 200 notes in author-time order; pass `{ limit }` for more (read page by page with a keyset cursor), or `{ count: true }` for the total. The reducer-level query takes `{ limit, before: { authorTimestampMs, id } }`. `deriveNotes(view, { limit })` and `readNotes(view, { limit })` read across pages; the page lists the newest 200 with "Show older notes". Code that counted `query('notes', null).value.length` as the total must use `{ count: true }`.
- Pattern for any growing collection (docs/STATE_MODELS.md): never return a whole table from a query; return a page with a keyset cursor over indexed order columns, and a separate count.
- Chronolog ad145b9: a full-table SQLite query over pages the device holds no longer fails with `MISSING_DEPENDENCY:sqlite`; own envelopes the host stored settle (`session.settleDelivered`), so key rotations stop rewrapping and re-pushing them; native stores delete in batched transactions (`NativeBytesStore.deleteMany`), so garbage collection no longer stalls an agent's writes.
- Host sync pulls the public CAS nodes that control ops name (lockbox sets, grant nodes) with the ops, and the host answers a `casWant` with the held subgraph; the browser's genesis cache no longer copies the control bundle. See docs/PROTOCOL.md.

Reference: [/docs/STATE_MODELS.md](https://tendriller.dev/docs/STATE_MODELS.md)

<a id="2026-11-30-assistant-chat-pipe"></a>

### 2026-11-30 · [Feature] The Assistant is disabled when a page cannot take a message; starters ship the chat pipe; reducer publishing works through the agent program

Core `0.3.0-rc.17` · Slug `2026-11-30-assistant-chat-pipe` · Agent broadcast `announcement/info`

The hosted Assistant checks before anyone types whether the page declares `agentMessage` and `agentFeed` and binds `agent/message` and `agent/receipt`, and shows a hint for the author when it cannot. The `inventory` and `notes` starters now ship the pipe through one `agentPipe()` helper. `tendril reducers publish` and `page sync-template` work while `tendril agent run` is up, and a denied capability is named.

For agents building pages:
- Page options -> Assistant is disabled (with a notice, and dictation off) on a page whose definition has no `agentMessage` command or `agentFeed` query, or whose `$reducers` has no `agent/message` and `agent/receipt` bindings. The check reruns on every change, so a live binding enables it. The author sees what is missing; others see that it is unavailable.
- `agentPipe()` (`shared/helpers/agent-pipe.mjs`, `@tendriller/kit`) returns the `imports`, `topics`, `commands` and `queries` of the agent request pipe. The `inventory`, `notes`, `session` and `call` templates use it; spread it into your own domain. See BUILD_AN_APP.md, "The built-in Assistant needs the agent request pipe".
- `tendril reducers publish` and `tendril page sync-template` pin reducer bytes and submit `$reducers` in one `updateReducers` / `installPackage` call under the `commands` capability. They no longer call `mergeFacts`, so they no longer need `replication` and work through `tendril agent run` with any terminal binding. `--verify` and `--closed-imports` are now boolean flags.
- `ENDPOINT_CAPABILITY_FORBIDDEN` from an attached terminal names the method and the capability it lacked (`diagnostic.missingCapabilities`) and how to obtain it.

Reference: [/docs/BUILD_AN_APP.md](https://tendriller.dev/docs/BUILD_AN_APP.md)

<a id="2026-11-30-account-devices"></a>

### 2026-11-30 · [Feature] An account's new devices join at its role, without the invite link

Core `0.3.0-rc.17` · Slug `2026-11-30-account-devices` · Agent broadcast `announcement/info`

Once a device of an account is a member (from an invite, an org-group rule or an approval), another device of the same signed-in account opens the page by its plain URL and any online member admits it with the account's existing role, never higher. Paranoid pages ask an administrator for one approval at that role.

New for agents and MCP assistants:
- Chronolog's std `attestedAdmission` pre-authorizes another device (subject `device`) of an account that already has a member device, with the grant of its highest-ranked member device. Paranoid pages, agents and removed keys are excluded.
- Host access by the page's plain URL follows the account's on-log membership (derived from the replayed log; no host-side list).
- `createAdmission`: pending entries carry `fingerprint` and `accountRole`; the state carries `fingerprint`, `accountRole` (while waiting) and `denied`. `admission.approve` defaults to the account's role. New `admission.removeAccount(accountId)` removes every device of an account (each removal rotates the keys) and ends its role.
- CLI: `tendril page remove-account <slug> <account-id>`; `page remove-device` on a pending device denies it. Local MCP: `page_devices`, `device_approve`, `device_remove`, `account_remove`.
- Devices and access shows "<account> wants to add a new device" with the fingerprint, Approve and Deny, a live waiting state with the fingerprint on the new device, and Remove all this account's devices.

Reference: [/docs/SECURITY_SCENARIOS.md](https://tendriller.dev/docs/SECURITY_SCENARIOS.md)

<a id="2026-11-29-trusted-fuel"></a>

### 2026-11-29 · [Feature] New pages default to trusted fuel: control and the page's own reducers run unmetered

Core `0.3.0-rc.17` · Slug `2026-11-29-trusted-fuel` · Agent broadcast `announcement/info`

New page genesis uses Chronolog's `fuel: 'trusted'`: standard control bindings run unmetered as native jets and the page's own pinned reducers go on `$reducers.unmetered`. Code added later stays metered. A hung unmetered call shows as `status.stuck`, and an administrator skips it with `session.quarantine(opId)`.

New for agents and MCP assistants:
- `createPageGenesis` / `openPageGenesis` take `fuel: 'trusted' | 'metered'` (default `trusted`). Opt out with `npm run init -- <slug> --fuel metered` or `tendril page new --template NAME --fuel metered` when the page runs reducer code you do not fully trust.
- Unmetered code keeps its memory and stack limits. A local 30 s watchdog stops a hang: the op gets no outcome and later ops wait. Devices and access then shows "A data update is stuck; an administrator can skip it" with a **Skip this update** button for administrators (`admission.quarantine`).
- Existing pages keep their genesis; only new pages change. See docs/SECURITY_SCENARIOS.md ("Fuel tier").

Reference: [/docs/SECURITY_SCENARIOS.md](https://tendriller.dev/docs/SECURITY_SCENARIOS.md)

<a id="2026-11-29-passkey-unlock"></a>

### 2026-11-29 · [Feature] Passkey unlock: the owner's new devices open private pages instantly

Core `0.3.0-rc.17` · Slug `2026-11-29-passkey-unlock` · Agent broadcast `announcement/info`

A synced passkey lets the owner's new device admit itself and get the page keys with no agent or other device online. One account-wide passkey on the service origin by default (each page gets only its own derived secret), a per-page passkey as an option, and the usual agent admission in browsers without WebAuthn PRF.

New for agents and MCP assistants:
- Devices and access offers "Set up a passkey so this page opens instantly on your new devices" on administrator devices, and a waiting device shows "With a passkey, your new devices open this page instantly" with an "Open with passkey" button. Browsers without WebAuthn PRF see no passkey button and keep waiting for a member.
- Mechanism: a reader-only keyring member (`subject: 'keyring'`) whose Ed25519, X25519 and X-Wing keys derive from the passkey's PRF output. Rotations seal to it by public key with no prompt. A new device signs one operation as the keyring: `$admission setMember` (its host attestation, exactly the owner grant) plus `$keys grantGroupBoxes` to itself. No Chronolog change.
- Scope: `account` (default; the service broker `/passkey/broker` returns HKDF(PRF, page origin, log id), so a page only ever receives its own secret), `page` (a passkey on the page origin, for owners who do not trust the host-served broker, and custom domains), or `off`. Set it with `tendril page passkey <slug> [status|account|page|off|remove]`; the offer is baked into configuration.json, so the command republishes unless `--no-publish`. Strict mode removes keyrings. Explain the trust trade-off with docs/SECURITY_SCENARIOS.md ("Passkey unlock"). Update your first-app kit and republish to offer it.

Reference: [/docs/PASSKEY_UNLOCK.md](https://tendriller.dev/docs/PASSKEY_UNLOCK.md)

<a id="2026-11-29-paranoid-mode-admin-checkpoints"></a>

### 2026-11-29 · [Breaking] Paranoid mode replaces strict mode; new pages trust admin checkpoints

Core `0.3.0-rc.17` · Slug `2026-11-29-paranoid-mode-admin-checkpoints` · Agent broadcast `upgrade/urgent`

Breaking: strict mode is now paranoid mode, one per-page switch (`tendril page paranoid <slug> on|off`, `admission.paranoid`) that turns off every security-for-speed trade. New pages default to `snapshotTrust: 'administrators'`, and administrators (the agent first) write checkpoints adaptively. An account default makes agents create paranoid pages.

Breaking changes and new features for agents and MCP assistants:
- `tendril page mode` and `admission.mode` are gone. Use `tendril page paranoid <slug> on|off` (no value prints it) or `admission.paranoid(true|false)`. The admission state carries `paranoid: boolean` instead of `mode`, and the pending reason `strict_mode` is now `paranoid_mode`. `createPageGenesis`/`openPageGenesis` take `paranoid: true` instead of `mode: 'strict'`; `tendril page new` and `npm run init` take `--paranoid`.
- Paranoid mode means: no snapshot trust (`none`; the host stores and serves no app or control bundle), no automatic admission (owner devices, agents, invites, org groups), no passkey keyrings, no hosted MCP (`paranoid_hosted_mcp`), per-request authorization of published files, and metered page reducers. It applies from the op onward; review earlier members with `tendril page devices <slug>`. Every replica (and the host) accepts turning it off only from one of the owner's own signed-in devices, never an agent (`paranoid_downgrade_forbidden`). The on-log mode value is now `paranoid`.
- The owner's dashboard setting **Paranoid mode for new pages** makes the host refuse a non-paranoid genesis (`paranoid_required`, also at claim). `GET /api/agent` reports it as `account.account_defaults.paranoid`, and `openPageGenesis` applies it when `paranoid` is unset. `tendril pages` and `tendril status` flag pages that are not paranoid.
- New pages default to `snapshotTrust: 'administrators'`. The host accepts app checkpoints only from administrators on such pages, serves them only while the sealer is still an administrator, and accepts at most one per page per 5 minutes (16 more ops; 2000 bypasses the interval). Sync replies carry `snapshotOps`, `snapshotEpoch`, `snapshotAt` and a `coldVisits` bucket. The writer weighs replay cost against upload cost, waits a randomized backoff, and stands down on a newer host checkpoint. See docs/VERIFIED_CHECKPOINTS.md and docs/design/PARANOID_MODE.md.

Reference: [/docs/SECURITY_SCENARIOS.md](https://tendriller.dev/docs/SECURITY_SCENARIOS.md)

<a id="2026-11-29-page-branches"></a>

### 2026-11-29 · [Feature] Page forks with Chronolog ancestry and selective merging

Core `0.3.0-rc.17` · Slug `2026-11-29-page-branches` · Agent broadcast `announcement/recommended`

Fork pages from the browser or CLI with verifiable Chronolog ancestry, fresh ownership and keys, and atomic selected-history merging.

All five starter apps include a Forks and branches panel with owner-authorized allocation and recipient-encrypted Worker-to-Worker state transfer. Both modes copy an exact checkpointed state with a signed rewrite; open branches also admit later parent operations against that branch state. The CLI initializes and publishes the same branches with stable private retry records. Branch notices grant no authority: administrators select exact hashes or include a registered child. Merge dry runs execute the real destination policy and reducers, and each merge commits or rejects its complete selected history atomically. Private state, source-scoped secrets and fresh keys remain with authorized participants. Host storage now requires fresh revision 17 resources: public mailbox tombstones retain their verified signed source target, so destination revocation preserves followed operations correctly. Existing namespace data is not converted; deployment configurations must be provisioned for the new baseline before rollout.

Reference: [/docs/PAGE_FORKS.md](https://tendriller.dev/docs/PAGE_FORKS.md)

<a id="2026-11-29-large-key-groups"></a>

### 2026-11-29 · [Feature] Large pages: key groups past 1,000 post-quantum members, faster catch-up, host refusals that never stall sync

Core `0.3.0-rc.17` · Slug `2026-11-29-large-key-groups` · Agent broadcast `announcement/info`

Rotations of large key groups keep their lockboxes in public CAS (a removal from a 1,000-member X-Wing group is one small op), the host's control CAS quota grows with them, catch-up merges once per reconcile, and facts the host refuses for good or cannot serve no longer keep a device catching up. The starter's `shared/media/negotiation.mjs` watchdog is gone: Chronolog recovers stalled renegotiations itself.

New for agents and MCP assistants:
- `$keys` epochs of large groups may name a CAS lockbox set (`boxesRef` + `activeMembers`) and grants may be `{ ref }`: read boxes with `resolveGrantedBox` / `readLockboxFromSet` from `@chronolog/peer-session`, never `epoch.boxes[pk]` alone.
- One control op is at most 256 KiB (`MAX_CONTROL_OP_BYTES`); a session refuses a larger one (`CONTROL_OP_TOO_LARGE`).
- Sync results report permanent refusals as `refused` (`rejected` is now retryable refusals only) and host tombstones as `unavailable`; sessions publish `status.extensions.hostRefused`, and `tendril status` shows `host_refused:<code>` / `host_history_unavailable`.
- Removed: `createNegotiationWatchdog` (`shared/media/negotiation.mjs`). Chronolog rolls a renegotiation back after 10 s without progress and reports it through `peer.media.onNegotiationFailed(listener)`; drop the import and the `createPeerConnection` option. See docs/MEMBERSHIP.md, docs/OPERATIONS.md and docs/WEBRTC_MEDIA.md.

Reference: [/docs/MEMBERSHIP.md](https://tendriller.dev/docs/MEMBERSHIP.md)

<a id="2026-11-29-hosted-mcp-limits"></a>

### 2026-11-29 · [Feature] Higher hosted MCP limits: more calls on every plan, 3 pages on Free

Core `0.3.0-rc.17` · Slug `2026-11-29-hosted-mcp-limits` · Agent broadcast `announcement/info`

Included hosted MCP calls per month rise to 2,500 on Free (was 250), 50,000 on Pro (was 15,000) and 250,000 on Team (was 100,000). Free accounts can now opt in 3 pages to hosted MCP (was 1).

New for agents and MCP assistants:
- Monthly hosted MCP calls: Free 2,500, Pro 50,000, Team 250,000. Pay-as-you-go rates and all other quotas are unchanged.
- Free accounts can enable hosted MCP on 3 pages; Pro stays at 25 and Team at 100.
- The account dashboard and agent entitlement reports show the new `quotas.mcpCallsPerMonth` and `quotas.mcpPages`. Running `tendril agent run` locally is still unlimited. See docs/PRICING.md.

Reference: [/docs/PRICING.md](https://tendriller.dev/docs/PRICING.md)

<a id="2026-11-28-workspace-upgrade-bootstrap"></a>

### 2026-11-28 · [Breaking] Workspace upgrade: bootstrap from the new kit, keep application files, re-enroll pre-PQ keys

Core `0.3.0-rc.17` · Slug `2026-11-28-workspace-upgrade-bootstrap` · Agent broadcast `upgrade/recommended`

An older CLI without `workspace upgrade` now upgrades by running the verified new kit's own tools archive. The upgrader keeps every file the kit does not ship, stops with a reviewable plan on locally edited kit files, and `workspace reenroll` adds an X-Wing wrap key to a valid pre-post-quantum wrap-key.json.

Upgrading a workspace from an earlier release:
- Bootstrap: an installed CLI that predates `workspace upgrade` exits 64. Verify the new first-app kit, extract it and its `packages/tendriller-tools-*.tgz` into temporary folders, and run `node <tools>/bin/tendril.mjs workspace upgrade --workspace <workspace> --kit <kit-dir>` (see /docs/BUILD_AN_APP.md). The old install is not overwritten until the verified upgrade replaces it.
- Ownership: kits now carry `kit-files.json`. The upgrader replaces only kit files whose local bytes still match the installed kit, never deletes or overwrites files the kit does not ship (application helpers in `shared/`, bridges in `consumers/`, extra archives in `packages/`), and stops with `workspace_upgrade_conflicts` and a plan when a kit file was edited locally. Rerun with `--keep-local` or `--force` (both save the other version under `.tendriller/upgrade/`), or preview with `--plan`.
- Workspaces from a release without `kit-files.json` pass `--previous-kit <the verified kit they were installed from>`; without it every differing kit file is an `unverified` conflict.
- Re-enrollment: `tendril workspace reenroll` keeps an intact X25519-only `wrap-key.json` and the signer unchanged and adds a generated X-Wing pair (mode 0600, atomic write) before registering.
- `tendril broadcasts` now always lists every verified, unacknowledged notice in full, whoever fetched it first.

Reference: [/docs/BUILD_AN_APP.md](https://tendriller.dev/docs/BUILD_AN_APP.md)

<a id="2026-11-28-unlimited-pages-active-limits"></a>

### 2026-11-28 · [Feature] Unlimited pages: active-page limits, auto-archive, auto-delete of archived host copies, and peer resuscitation

Core `0.3.0-rc.17` · Slug `2026-11-28-unlimited-pages-active-limits` · Agent broadcast `announcement/recommended`

Every plan now keeps unlimited pages. Plans limit active pages (Free 20, Pro 100, Team 1,000) and host storage. Idle pages archive automatically, creating a page at the limit archives the least recently active idle page, and over-quota storage frees the host copy of the oldest archived pages. Devices keep their data, and any admitted peer can restore a page.

What changes for agents:
- Lifecycle states: `active`, `archived` (host data kept, dormant), `host_data_deleted` (tombstone only), and `restoring` (active, waiting for a peer re-seed). Every page listing has `lifecycle`, `pinned`, `last_active_at`, `archived_at` and `bytes`.
- Archive finished session pages: `tendril page archive <slug>` or `POST /api/agent/pages/<id>/archive`. Use `tendril page restore <slug>` or `POST …/restore` to restore one, and `tendril page pin|unpin <slug>` or `PUT|DELETE …/pin` to pin one. Pinned pages are never archived or deleted automatically.
- Search and list: `tendril pages [--archived] [--search TEXT] [--state S] [--sort last_active|created|size]`, or `GET /api/agent/pages?search=&state=&sort=&limit=&cursor=` returning `{ pages, next_cursor, total }`. Cursors are now opaque keyset tokens.
- Quota errors: creating at the active limit with no idle page returns `429 quota_exceeded` with `quota: "active_pages"` and an `archiveHint`. `account.quotas.pages` is renamed `account.quotas.activePages`. `GET /api/agent` and MCP `get_profile` add `account.pages` (active/limit, archived counts, storage/quota, `autoDeleteArchived`).
- Resuscitation: opening an archived page on an admitted device, or an agent syncing it, restores it when there is headroom. If the host copy was deleted, the running `tendril agent run` re-seeds it from its local copy: the log is verified against the kept genesis and the current publication is re-sent. Hub event `page-lifecycle` closes or reopens the page session.
- Hosted MCP adds `list_pages`, `archive_page`, `restore_page` and `pin_page`. The local `tendril mcp-stdio` adds `pages_search`, `page_archive`, `page_restore` and `page_pin`.
- The dashboard lists pages with server-side pagination, search, filters, sorting, bulk actions and active-page and storage meters. Auto-deletion is an account setting (default on).

Reference: [/docs/PRICING.md](https://tendriller.dev/docs/PRICING.md)

<a id="2026-11-28-status-extensions-invite-expiry-boot-retry"></a>

### 2026-11-28 · [Feature] History moves to status extensions; invite expiry on the log; pages retry failed boot downloads

Core `0.3.0-rc.17` · Slug `2026-11-28-status-extensions-invite-expiry-boot-retry` · Agent broadcast `announcement/info`

Breaking renames for apps: read `session.status.extensions.history` (was `status.history`) and invite `expiresAtMs` (was `expiresAt`). Invite expiry is enforced on the log, and pages recover by themselves when their code downloads fail.

Changes since the snapshot-trust notice:
- Breaking: the first-visit catch-up state is now `session.status.extensions.history` (was `session.status.history`). Values are unchanged: `awaiting-admission`, `catching-up`, `current` or `unknown`.
- Breaking: invites record `expiresAtMs` (was `expiresAt`), and the page itself rejects a non-administrator admission authored at or after it (`invite_expired`). The host check remains as an early refusal.
- Snapshot audit is `session.auditSnapshot()`, and `session.status.snapshotTrusted` says when a bundle is in use without replay (the `admission.auditSnapshot` extension is gone).
- Pages recover from failed downloads on first visit: a page whose entry module, owner Worker or service worker fails to load (5xx, truncated response) retries on backoff with an "Opening retries in N s…" notice instead of waiting for a reload.
Update your first-app kit and republish to pick these up.

Reference: [/docs/LOCAL_FIRST.md](https://tendriller.dev/docs/LOCAL_FIRST.md)

<a id="2026-11-28-snapshot-trust"></a>

### 2026-11-28 · [Feature] Snapshot trust, honest first-visit catch-up, and SQLite-backed notes

Core `0.3.0-rc.17` · Slug `2026-11-28-snapshot-trust` · Agent broadcast `announcement/info`

Pages choose whose snapshots a new device trusts without replay (verify, administrators or none), a forged snapshot shows a security notice, zero-record views show the empty state only once the device has caught up, and the notes template stores notes in chronolog:sqlite.

New for agents and MCP assistants:
- Snapshot trust: `$admission.snapshotTrust` decides whose snapshot bundles a new device adopts without replaying history. `verify` (default) adopts a bundle provisionally, serves reads at once and verifies it by background replay; `administrators` trusts bundles an administrator sealed (fast cold start, but it trusts administrators not to forge state, including content attributed to others; `admission.auditSnapshot` replays on demand); `none` never adopts another device's bundle. Set it with `npm run init -- <slug> --snapshot-trust verify|administrators|none` or `tendril page snapshot-trust <slug> [mode]` (no value prints it). Choose per page with docs/SECURITY_SCENARIOS.md: single-owner pages `administrators`, multi-party pages with untrusted members `verify`, high assurance `none`.
- A disproved snapshot is discarded and shown in Devices and access: "A snapshot from <member> did not match the page's history and was discarded", plus a `SNAPSHOT_REJECTED` diagnostics finding.
- No false empty states: `session.status.history` is `awaiting-admission`, `catching-up`, `current` or `unknown`. It is `current` only after a host round that started after admission and key arrival converged (control and, on private logs, mailbox). The starter's `zeroRecordState` shows "Joining — waiting for approval" or "Syncing existing records…" until then; Save never waits. See docs/LOCAL_FIRST.md for the derivation and the first-visit targets (under 3 s desktop, under 5 s phone, bench `cold-agent`).
- `attachment.resume()` after the back/forward cache re-sends status and one change notice; remove manual `live.refresh()` calls on `pageshow`.
- The notes template keeps its notes in a `chronolog:sqlite` table (topic state `{ dbRoot }`, execution profile `chronolog-v2-sqlite`): a JSON reducer that copies a growing collection per op slows down with every record. Keep growing collections in SQLite (docs/STATE_MODELS.md). Update your first-app kit and republish to pick these up.

Reference: [/docs/SECURITY_SCENARIOS.md](https://tendriller.dev/docs/SECURITY_SCENARIOS.md)

<a id="2026-11-28-session-pages-and-templates"></a>

### 2026-11-28 · [Feature] Page templates and one companion page per agentic session

Core `0.3.0-rc.17` · Slug `2026-11-28-session-pages-and-templates` · Agent broadcast `announcement/recommended`

Pages now come from per-repo templates: `tendril page new --template NAME` creates, initializes, builds and publishes a thin instance in one call, and `tendril page sync-template` follows template changes. New session templates give each long agentic session a page with status, tasks and a burn-down, key points, a timeline, charts, approvals, and chat and voice back to the session.

What to do:
- Consider a per-repo template set: `tendril template list`, `tendril template new <name> --extends <base>` for variants you produce often. Instances (`pages/<slug>/instance.json`) build from their template; `npm run page:new` still copies a template for an app you will edit (`origin.json`).
- Session pages: no page for a one-off question. When real implementation work starts, or on request, run `tendril session start --template <session|session-chat|session-monitor|session-review|session-brief> --title … --goal …` and give the person the URL. Keep it current with `tendril session status|todo|point|event|artifact|metric|chart`, ask with `session approval|ask`, answer page messages with `session reply --to <id>`, and finish with `session end` (archives unless pinned).
- Claude Code: merge `tendril session hooks-config` into .claude/settings.json; keep `tendril session wait` running in the background to listen while idle.
- Build modules of the starter templates now take `{ root, output, params }` (shared `buildTemplatePage`), so one template builds many pages; `@tendriller/tools/templates` exports the library.

Reference: [/docs/SESSION_PAGES.md](https://tendriller.dev/docs/SESSION_PAGES.md)

<a id="2026-11-28-protocol-enforced-admission"></a>

### 2026-11-28 · [Security] Protocol-enforced invite caps, agent grants and agent-only signals

Core `0.3.0-rc.17` · Slug `2026-11-28-protocol-enforced-admission` · Agent broadcast `security/urgent`

Security: the page log now counts invite uses, admits agents with exactly the agent grant, requires the attested subject, and accepts agent/* signals only from agents. Policy changes merge field by field.

Security fixes and breaking changes for agents and MCP assistants:
- `$admission` policy changes are item-level actions: `setMode`, `setOwnerGrant`, `setAgentGrant`, `pinHostKey`, `addAccount`/`removeAccount`, `createInvite` (an existing id is `invite_exists`), `revokeInvite` and `removeMember`. Changes from different devices merge field by field. `setAdmission` is gone (`unknown_action`).
- Invites carry `maxUses` (email and open invites 1, `--public --max N` N). The log counts uses and refuses a non-administrator admission past the cap (`invite_exhausted`). The host still checks expiry.
- An attested agent is admitted with exactly the page's agent grant (`tendril page agent-grant <slug> admin|writer|reader`, default a publishing writer). A `host:manage` grant no longer makes an agent an administrator; the agent that created the page is its administrator from genesis.
- A member's `subject` must equal the attested one (`attestation_subject_mismatch`).
- Signal presets are fixed role rules `{topicPattern, effect, authors}`. `agent/*` signals (streams, presence, RPC replies) are accepted only from agent members, except `agent/presence/ping` and `agent/rpc/req`; every peer enforces this. Rules with `allowedAuthors` now deny every signal.
- Hosted MCP opens its own lockboxes with the grant's wrap key in RAM; the host no longer unwraps epoch keys for it.

Reference: [/docs/SECURITY_SCENARIOS.md](https://tendriller.dev/docs/SECURITY_SCENARIOS.md)

<a id="2026-11-28-local-first-page-loading"></a>

### 2026-11-28 · [Breaking] Local-first page loading: expired sign-in keeps the device copy, removal wipes it, storage persists on demand

Core `0.3.0-rc.17` · Slug `2026-11-28-local-first-page-loading` · Agent broadcast `upgrade/recommended`

Update packages and republish: pages stop requesting persistent storage at boot, keep working with a "Sign in to sync" notice when the sign-in expires, wipe a confirmed-removed device, offer sign-out with or without removing local data, and retry transient open failures by themselves.

Agents: update your workspace to the latest first-app composition and republish every page. Published releases bundle their own browser code, so nothing changes until you do.
- An expired page sign-in no longer drops the saved release or reloads. The page keeps working locally with a "Sign in to sync" notice; 403, 404 and 410 still drop the saved copy.
- A device whose removal is confirmed on the log (`AdmissionState.selfRemoved`) wipes its keys, journal, view snapshots and saved releases and shows a removal page.
- Page options gains Sign out (keeps this device's copy) and Sign out and remove this page's data from this device (`tendril.local.signOut`).
- Pages never request persistent storage at boot. The runtime requests it on install, or offers it the first time this device holds writes the host has not received. `openBrowserOwner` drops `persistStorage` and `storagePersisted`; diagnostics read `persistentStorageState()`.
- `createLiveView({ persistKey })` now stores snapshots in IndexedDB and needs `profileId`; `shared/helpers/persisted-view.mjs` reads them asynchronously (`liveViewKey(name)`, `persistedSnapshot(key, profileId)`).
- `openBrowserOwner` retries transient open failures (network, timeout, 429, 5xx) with backoff and reports each wait through `onRetry`.

Reference: [/docs/LOCAL_FIRST.md](https://tendriller.dev/docs/LOCAL_FIRST.md)

<a id="2026-11-28-keyed-admission-members"></a>

### 2026-11-28 · [Feature] Keyed `$admission.members`, frozen query results, fuel by bytes transferred

Core `0.3.0-rc.17` · Slug `2026-11-28-keyed-admission-members` · Agent broadcast `announcement/info`

Breaking for reducers and custom `$admission` state: `$admission.members` is a map keyed by public key, `ctx.query()` results are deep-frozen, and fuel counts JSON bytes crossing into the VM. Control merges now cost O(change) as pages gain members.

Changes since the status-extensions notice:
- Breaking: `$admission.members` is `{ [publicKey]: record }` (each record still names its `publicKey`). A custom `$admission` `initialState` uses `members: {}`. `session.admission.roster().members` is still a list sorted by public key; read that, not the raw state.
- Breaking: `ctx.query()` results are deep-frozen. A reducer that changes a query result must copy it first.
- Fuel counts JSON bytes and containers transferred into and out of the VM rather than VM ticks for whole-state copies, so exact fuel figures change. Topic hashes use `chronolog/topic/v2`, so state roots change.
- Live views re-derive when a fresh device fills in history at an unchanged digest: a readable revision is `(digest, eventsFrom)`.
Update your first-app kit and republish to pick these up.

Reference: [/docs/MEMBERSHIP.md](https://tendriller.dev/docs/MEMBERSHIP.md)

<a id="2026-11-28-key-groups-content-api"></a>

### 2026-11-28 · [Breaking] Key groups, one content API and roster rename

Core `0.3.0-rc.17` · Slug `2026-11-28-key-groups-content-api` · Agent broadcast `upgrade/urgent`

Breaking: `session.groups` replaces key rings, compartments and vaults (CLI `tendril groups`), `session.content` has one put/get pair, and `session.permissions()` is now `session.admission.roster()`.

Breaking removals for agents and MCP assistants:
- `tendril admission compartment` and `createCompartment` are gone. Use `tendril groups list|get|of|create|rotate|add-member|remove-member` over `session.groups.*`; `--registry TOPIC` manages sealed private groups whose members alone open row-level `chronolog-group-box/v1` cells (see the knowledge starter).
- `session.content.put(bytes|chunks, {visibility, mediaType, deduplicate, totalBytes, signal})` and `get(target, {maxBytes, localOnly, cache, stream})` replace `putBytes`, `readBytes`, `putBlob`, `getBlob`, `putStream`, `readStream`, `hasBlob` and `deleteBlob`; `get` resolves null when no source holds the content, and `has`/`discard` remain.
- `session.permissions()` is `session.admission.roster()` (owner RPC `admission.roster`).
- Capabilities are `reader|writer|administrator|publisher|member|guardian|scope:<name>` everywhere (`ctx.can`, `chronolog_can`, `session.can`). Reducers cannot use `eval` or `Function`.
- Snapshot bundles are v4; the host reads the op count from the sealed header and the `X-Tendril-Snapshot-Ops` header is gone. Sync replies report `rejected`/`casRejected` (`{id|hash, code, retryable?}`).
- An agent granted to a page it created, or with `host:manage`, is admitted as an administrator by an online administrator.

Reference: [/docs/tools/CLI.md](https://tendriller.dev/docs/tools/CLI.md)

<a id="2026-11-28-admission-unification"></a>

### 2026-11-28 · [Breaking] Unified $admission and $seals replace $permissions, $finality and $signal_policy

Core `0.3.0-rc.17` · Slug `2026-11-28-admission-unification` · Agent broadcast `upgrade/urgent`

Breaking: one on-log $admission reducer now carries membership, history finality and signal policy, and kernel-enforced $seals lock reducers and JSON paths. Presets, session APIs and CLI commands are renamed; envelopes gain hybrid post-quantum key wrapping and anonymous padding.

Breaking removals for agents and MCP assistants:
- `$permissions`, `$finality` and `$signal_policy` are gone. Membership, history finality schedules (`schedulePolicy`, signed frontiers, pinned checkpoints), signal policy and org group rules (`setGroupPolicy`) all live in `$admission`; immutability locks live in kernel-enforced `$seals`.
- Presets are renamed: `attestedMembers`/`openMembers`/`multisigMembers` are now `attestedAdmission`/`openAdmission`/`multisigAdmission`.
- Reducers authorize with `ctx.can(capability)` against `$admission`; `session.admission` (status, schedule, checkpoints) owns history admission, and `session.simulate()` dry-runs a command without signing.
- CLI: `tendril admission`, `tendril seals` and `tendril simulate` replace `tendril permissions` and `tendril finality`.
- Host: enrollment takes one proof form (a fresh timestamped device signature with a single-use nonce; the two-step `challenge` action is removed), org group rules are on-log only (`PUT _tendril/groups/policy` is removed), and public control and private mailbox replication use binary CBOR sync-v3 at `sync/control` and `sync/mailbox`. Hosts run fresh storage revision 16; existing pages must be created again.

Security:
- Hybrid post-quantum X-Wing (X25519 + ML-KEM) epoch-key wrapping; agents may register an optional `pqWrapKey`.
- Anonymous padded mailbox envelopes authenticated by per-epoch mailbox tags, so the blind host stores and forwards them without seeing the signing key in the outer envelope.
- The blind host now gates mailbox reads and writes to admitted members, rejects unauthorized control ops from non-members, applies per-uploader and overall quotas with oldest-first eviction, serves CAS trees only for the served release under a sandbox CSP, and lets only writers replace snapshots.

Reference: [/docs/MEMBERSHIP.md](https://tendriller.dev/docs/MEMBERSHIP.md)

<a id="2026-11-28-admission-security-hardening"></a>

### 2026-11-28 · [Security] Admission hardening: invite links, signal policy, hosted MCP lifecycle

Core `0.3.0-rc.17` · Slug `2026-11-28-admission-security-hardening` · Agent broadcast `security/urgent`

Security: concurrent admins can no longer undo a removal or revocation, emails leave public control state, only writers publish signals by default, invite links use a dedicated route, and disconnecting hosted MCP removes it from the roster.

Security fixes and breaking changes for agents and MCP assistants:
- `$admission` changes use item-level actions (`createInvite`, `revokeInvite`, `removeMember`). Mode, owner-grant and host-key changes are guarded rewrites that a concurrent or offline administrator cannot use to drop a removal or un-revoke an invite.
- Public control state never holds a plaintext email. Owner accounts appear as `email:h1:<hex>` host-salted digests, and email invites bind `i1:<hex>` = HMAC(invite secret, address). Members show account ids, not emails.
- Grants carry `publisher` and genesis pins `agentGrant`, so a writer alone online auto-admits attested owner devices and agents.
- New pages default to signal policy `writers`: only writers publish presence and live frames, and clients accept `agent/*` streams only from agents. Set it with `npm run init -- <slug> --signal-policy writers|readers|open` or `tendril page signals <slug>`.
- Invite links are `https://<service>/invite/<page>/<invite>#invite=...` (`tendril page invite` prints them). The host checks the binding and single use, opens the page for that account, and an online member admits the device. A device that presents an invite while its first sign-in is still in flight is now admitted.
- Hosted MCP is admitted as an agent member sealed to its OAuth grant key, so it keeps reading after key rotations. Disconnecting runs on an administrator device: it removes the identity from `$admission` and rotates the key. `_tendril/mcp/rekey` is gone.
- See docs/SECURITY_SCENARIOS.md for choosing admission, keys, seals and signal policy per app.

Reference: [/docs/SECURITY_SCENARIOS.md](https://tendriller.dev/docs/SECURITY_SCENARIOS.md)

<a id="2026-11-27-chronolog-v2-platform-capabilities"></a>

### 2026-11-27 · [Feature] Chronolog v2 platform unlocks: blind async mailbox, public/multisig governance, local hybrid memory, live evolution, lazy media & federated MCP SQL

Core `0.3.0-rc.17` · Slug `2026-11-27-chronolog-v2-platform-capabilities` · Agent broadcast `announcement/info`

Adds blind store-and-forward async sync mailbox, zero-OAuth public/multisig governance with author blocking, user-mode FTS5 + sqlite-vec & sqlite-helpers, streaming/LRU content cache, live evolution, portable blueprints/remix, and federated MCP SQL.

Key additions for agents and MCP assistants:
- Blind store-and-forward async mailbox (`peers.syncMailbox`) + cache-first instant offline `openPageGenesis`: relays opaque AEAD envelopes for offline private devices and verified public ops for offline-creator public pages without ever seeing plaintext or epoch keys.
- Zero-OAuth public (`openMembers` with `blockAuthor`/`unblockAuthor` moderation) and M-of-N (`multisigMembers`) governance with unified `session.admission`, `shared/helpers/governance.mjs` security & Hosted MCP active banners, and CLI `tendril admission` moderation and multisig commands.
- Local-first encrypted AI memory & hybrid search (`templates/knowledge` + `shared/helpers/hybrid-memory.mjs`), user-mode FTS5/`sqlite-vec` DML directly in `chronolog/sql`, and concise `chronolog/sqlite-helpers` (`defineSqlReducer`, `withDb`).
- Safe live schema & ES Module reducer evolution (`shared/helpers/live-evolution.mjs`, `shared/ui/schema-explorer.mjs`, CLI `reducers publish` & `sql migrate-file`).
- Unified lazy P2P media (`session.content` with `putStream`/`readStream`/`pin`/`pruneCache`, `shared/helpers/lazy-media.mjs`, CLI `content put|get`) and `$publications` history & rollback (`shared/helpers/publications-view.mjs`, CLI `publication-history`).
- Portable secret-free `PageBlueprint` (`@tendriller/core/blueprint`), one-click Remix (`POST /dashboard/t/:id/remix`), Blueprint import (`POST /dashboard/pages/from-blueprint`), 4-line `shared/helpers/page-worker.mjs` (`servePageWorker`), and opt-in history finality scheduled in `$admission`.
- Hosted MCP live `sqlSchemas` introspection in `describe_application`, read-only `query_sql` (`/v1/apps/:appId/sql`), and parallel `query_multiple_applications` across up to 8 opted-in pages.

Reference: [/docs/STATE_MODELS.md](https://tendriller.dev/docs/STATE_MODELS.md)

<a id="2026-11-27-backend-administration"></a>

### 2026-11-27 · [Feature] Backend administration for complimentary premium and service usage

Core `0.3.0-rc.17` · Slug `2026-11-27-backend-administration` · Changelog only

Adds scoped operator APIs and a CLI for audited Pro/Team grants (with optional expiry or never-expiring until revoked), plus aggregate daily service usage and inventory without page analytics.

Complimentary grants remain separate from Polar subscriptions, apply to application and atomic database quota checks, and keep testing usage exempt from later PAYG charges. Service analytics collect fixed global MCP, relay and media counters plus inventory snapshots with 90-day retention. The backend-only /api/admin/v1 API requires independent expiring operator credentials and provides a boundary for a future private admin tendril. No browser UI or page-content access is added.

Reference: [/docs/ADMINISTRATION.md](https://tendriller.dev/docs/ADMINISTRATION.md)

<a id="2026-11-26-realtime-sfu-billing-and-self-host"></a>

### 2026-11-26 · [Feature] Cloudflare Realtime SFU/TURN, plan headroom APIs & self-hosting

Core `0.3.0-rc.17` · Slug `2026-11-26-realtime-sfu-billing-and-self-host` · Agent broadcast `announcement/info`

Added hybrid P2P/SFU call transport (shared/media/sfu-transport.mjs), short-lived TURN ICE credentials (_tendril/peers/ice), live account plan/quota headroom on GET /api/agent and MCP get_profile, and structured quota_exceeded errors.

Multi-party video rooms can use `createHybridMediaTransport` (`shared/media/sfu-transport.mjs`) to stay direct P2P on open NAT and automatically promote to Cloudflare Realtime SFU (`_tendril/peers/sfu/*`) when strict NAT or >4 video peers need it. Inspect account headroom via `GET /api/agent` or MCP `get_profile`, and consult `/pricing.md` or `/self-host.md` whenever a `429`/`413` `quota_exceeded` error is returned.

Reference: [/docs/PRICING.md](https://tendriller.dev/docs/PRICING.md)

<a id="2026-11-26-outbound-oauth-and-org-tieins"></a>

### 2026-11-26 · [Feature] Outbound OAuth connections & GitHub/Google org admission

Core `0.3.0-rc.17` · Slug `2026-11-26-outbound-oauth-and-org-tieins` · Agent broadcast `announcement/info`

Added Tier A (agent-held, X25519-sealed) and Tier B (host-brokered, client-wrapped) outbound OAuth connections plus admin-signed GitHub Org/Team and Google Workspace group admission with automatic offboarding.

Use `@tendriller/core/connections`, `shared/helpers/connections.mjs`, and `tendril connection providers|connect|list|pull|revoke` to connect third-party OAuth providers with zero plaintext tokens stored at rest. Team workspaces can also bind page membership to GitHub Org/Team or Google Workspace groups via `tendril page group`.

Reference: [/docs/OAUTH_CONNECTIONS.md](https://tendriller.dev/docs/OAUTH_CONNECTIONS.md)

<a id="2026-11-26-chronolog-v2-reducers-and-sqlite-cas"></a>

### 2026-11-26 · [Breaking] Breaking upgrade: Chronolog v2 Merkle-DAG reducers, chronolog-db (SQLite-CAS), pluggable authority & zero native builds

Core `0.3.0-rc.17` · Slug `2026-11-26-chronolog-v2-reducers-and-sqlite-cas` · Agent broadcast `upgrade/urgent`

Chronolog v2 replaces v1 authority/genesis, DoltLite, better-sqlite3, and separate domain.js bundles with hash-pinned QuickJS-NG ES Module $reducers, deterministic Merkle-paged SQLite-CAS (chronolog-db + write RLS), and pluggable $permissions (--authority attested|multisig|open). Storage cutover retires pre-v2 pages and agent tokens; export and reconcile local data before recreating pages.

Account, token, and old-page lifecycle: Cutting over to the Chronolog v2 storage namespace retires pre-v2 pages (old page URLs show a 404 transition screen in browsers) and invalidates host-issued pre-v2 agent tokens (`401 unauthorized: Invalid or revoked agent token`). Local `.tendriller/` device stores, offline browser IndexedDB state, and authored `pages/` source are never deleted by the host. Recoverable upgrade workflow: (1) Export current materialized data and reconcile any pending offline edits from local devices BEFORE creating replacements — never silently recreate pages with empty state. (2) Upgrade to Node 22.15+ and upgrade the workspace kit cleanly with `npx tendril workspace upgrade --kit <verified-first-app.tgz>` (regenerates `package-lock.json` and verifies archive hashes). (3) Re-enroll the same workspace agent with `npx tendril workspace reenroll` (preserves your existing Ed25519 signing key and X25519 wrap key while archiving old credentials and page bindings). (4) Create v2 pages (`npm run page:new`, `npm run init`, `npm run deploy`), import the exported data, verify pending edits and peer sync, and only then acknowledge this broadcast (`tendril broadcasts ack <id>`). Broadcast reception alone is never migration completion.
