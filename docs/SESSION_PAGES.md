# Session pages and page templates

Use a [Project Hub](PROJECT_HUB.md) when several coding sessions should share one
page. Use a standalone session page when one task needs its own URL, approvals,
and history. Both work with manual commands and optional harness hooks.

A **session page** is a Tendriller page for one agentic coding session: one Claude Code
session, Codex thread, or Antigravity conversation. While the agent works, the page shows
what is happening now, the key points, a task list with a burn-down, a timeline, charts,
machine metrics, artifacts, and the decisions waiting for the person. The person can chat
(text or voice) with the running session from any device, answer its questions, approve or
deny a risky step, or ask it to pause, stop, or report what it is doing.

Session pages are produced in volume from **templates** — either **repo-scoped** in
`.tendriller/templates/<name>/` (committed alongside your code, taking precedence) or
**workspace-scoped** in `<workspace>/templates/<name>/` — and wired into any Git repository
through **portable, fail-open harness hooks**, **distinct per-page agent handles**, and a
**ref-counted on-demand shared client**. This guide covers the full lifecycle.

## Design your repo's templates first (the grill-me pass)

A generic status page is a fine fallback, but a session page feels indispensable when it
matches the actual work a repository does. Before wiring hooks into a repo, run a short
**grill-me interview** with the developer (2–4 focused questions) and build 2–3 bespoke
templates in `.tendriller/templates/`:

1. **What are your recurring long-running agent tasks in this repo?**
   For example: PR/commit code reviews, multi-step feature/bugfix runs, release & deploy
   qualification, incident triage, or long benchmark/training sweeps.
2. **What do you want to see in the first 3 seconds on your phone vs. desktop?**
   For example: a clear verdict banner + severity-grouped `P0`/`P1`/`P2` findings with file
   paths; a live pass/fail check-gate matrix; a release SHA/target strip with an approval gate;
   or live throughput/GPU sparklines.
3. **What structured signals should the agent publish as it works?**
   Every `session` page stores arbitrary structured JSON under `session data set <key> <json>`
   (with built-in rich rendering for `verdict`, `checks`, and key-value cards) plus `--severity`,
   `--file`, and `--meta JSON` on points, events, artifacts, and todos — so bespoke templates
   can render domain cards while every standard `tendril session` CLI command continues to work.
4. **What visual identity makes each template recognizable at a glance?**
   Pick a distinct `icon`, `themeColor`/`accent`, and focused component `layout` so a code
   review board looks unmistakably different from a release ship desk or a feature run.

Scaffold each repo template into `.tendriller/templates/<name>/` (`--extends` for a
manifest-only layout/accent variant, or `--from session` for a bespoke HTML/JS layout):

```sh
tendril template new code-review --from session --repo . --title "Code review"
tendril template new release-ship --extends session-review --repo . --title "Release ship"
```

Render each custom template in headless Chromium at **desktop (`1280×900`)** and **phone
(`390×844`)** in light and dark mode with realistic fixture data, refine until there is zero
clutter or empty-box noise, commit `.tendriller/templates/` to Git, and list them with their
`choose` hints in `AGENTS.md`.

## Quick setup: On-Request OR Automatic Hooks (equal footing)

Tendriller supports two first-class workflows — pick whichever fits your team:

- **User-triggered / on-request (zero hooks):** Do not install harness hooks. Run the
  one-time machine setup below (`tendril workspace default ~/agent`), then ask an agent
  whenever you want remote visibility (*"connect this session to our Project Hub"* /
  *"start a code-review companion page"*), or run `tendril hub join --handle <name>` /
  `tendril session start --handle <name>` explicitly. Zero background activity until requested.
- **Automatic / hooked (portable per-repo):** Commit fail-open hooks once with
  `tendril session install --harness all --portable` so substantial coding sessions across
  Claude Code, Codex, and Antigravity connect automatically and push page messages at tool
  and turn boundaries (while one-off questions still spawn nothing and contributors without
  Tendriller see zero errors).

### 1. One-time machine setup

Install the standalone `tendril` binary with the [install command](tools/CLI.md#install), which puts it at
`~/.local/bin/tendril` and needs no Node. Do not put an npm copy ahead of it on your shell path
([why](tools/CLI.md#one-tendril-per-shell)). Then point your
machine default at your initialized Tendriller workspace:

```sh
tendril workspace default ~/agent
```

This writes `${XDG_CONFIG_HOME:-~/.config}/tendriller/workspace.json`. Session commands
and hooks resolve the workspace in order:

1. Explicit `--workspace DIR` or `TENDRIL_WORKSPACE`
2. Nearest parent directory containing `tendriller.json`
3. Nearest parent directory containing a gitignored `.tendriller-workspace` file (single line with a workspace path, for per-repo overrides)
4. User default (`~/.config/tendriller/workspace.json`)

If none exist, `tendril session hook` exits `0` with no output (**fail-open**).

### 2. Per-repo setup (commit to Git)

Inside any repository where you want session companion pages across Claude Code, Codex,
and Antigravity:

```sh
tendril session install --harness all --portable
```

This creates or safely merges (without clobbering existing user hooks) three portable,
zero-hardcoded-path hook files:

- `.claude/settings.json` (Claude Code)
- `.codex/hooks.json` (Codex CLI 0.172+)
- `.agents/hooks.json` (Antigravity 1.5+)

Each command uses the fail-open guard (no `tendril` on PATH, or one that fails, never fails the harness's turn):

```sh
command -v tendril >/dev/null 2>&1 || exit 0; tendril session hook [--harness <name>] <event> || exit 0
```

Add `.tendriller-workspace` to `.gitignore` and paste the concise snippet in
[Turn it on in a repository](#turn-it-on-in-a-repository) into `AGENTS.md` (and `CLAUDE.md`
if your repo keeps a separate Claude file).

## Shared on-demand client & ref-counted session leases

Multiple concurrent coding sessions across one or more repositories share **one**
`tendril agent run` client per workspace, without leaving background daemons running after
all sessions finish:

- **Standing daemon reuse:** If you already run `tendril agent run` under `systemd` or
  `launchd` (for example, to keep always-on personal pages online), session commands reuse
  it and never stop it.
- **Auto-start on first session (`--on-demand`):** When no daemon is listening, the first
  `tendril session start` acquires a lease in `.tendriller/sessions/leases/` and spawns a
  detached `tendril agent run --on-demand --idle-grace 60` (disable with `--no-auto-agent`
  or tune with `--idle-grace S`). One-off questions that never start a page spawn **zero**
  daemons. `session start` runs this before it publishes the page and stops with
  `PAGE_LISTENER_UNAVAILABLE` when the page could not be heard from here
  ([how listening starts](CONVERSATION_DELIVERY.md#listening-starts-with-page-creation)).
- **Ref-counted auto-shutdown:** Each active session holds a lease (refreshed on CLI calls
  and hooks; `tendril session wait` holds its own PID-bound waiter lease). When a session
  ends (`tendril session end` or `SessionEnd`), its lease is released immediately and its
  session record is marked `endedAt` so subsequent `Stop` hooks never re-acquire a lease.
  Once **zero** active leases remain, the `--on-demand` daemon counts down `--idle-grace`
  seconds (cancelling immediately if a new session arrives) and exits cleanly.
- **Crash/reboot safety:** `tendril session leases` lists active leases, evicted stale
  leases, and daemon status. Stale leases are evicted automatically on OS reboot (`bootId`),
  dead owner PID, or idle TTL expiry (4 h for Claude Code / Codex which fire `SessionEnd`;
  20 min default / 15 min idle-trimmed for Antigravity which has no `SessionEnd` event).

```sh
tendril session leases                                   # inspect active leases and daemon mode
tendril agent run --on-demand --idle-grace 60            # start an on-demand daemon manually
```

## When to create a session page

| Situation | Page? |
| --- | --- |
| A one-off question, a short explanation, a single small edit | No page (and zero daemon started) |
| Real implementation work starts: several steps, minutes or longer, tests to run | Yes, at the start of implementation |
| The person asks for a page, a dashboard, or a way to follow along | Yes, now |
| The person wants to steer from their phone or step away | Yes, and arm `tendril session wait` (below) |
| The same session resumes later | Reuse its page (`tendril session start` resumes it) |

`tendril session start <slug>` takes a page you name instead, a new one or one that exists, and makes
it this conversation's page. It prints what people wrote there and what to do next. Ending the session
does not archive such a page unless it is a session page. In a container that goes away, see
[Claude Duet](CONVERSATION_DELIVERY.md#claude-duet).

Do not create a page for every message. Create it when the work begins, give the person its
URL in your reply, and keep it current as you go. When the session ends, run
`tendril session end` (archives the page unless pinned and releases the daemon lease).

## Distinct per-page agent handles

Every connected page in a workspace must have its own **descriptive, distinct `@handle`**
(for example `--handle review-pilot`, `--handle feature-wright`, `--handle release-captain`),
stored per page in `tendriller.json` (`pages.<slug>.handle`) and synced to each page's host
roster (`agent_grants.handle`). One shared `tendril agent run` process serves all of them
under one workspace credential with their individual handles.

Generic placeholder handles (`personal-agent`, `agent`, `default`, `default-agent`, `unnamed`,
etc.) are rejected at registration, page creation, and connection time (`409 agent_handle_required`).
An agent cannot connect to a page until it chooses an appropriate handle:

```sh
tendril session start --handle review-pilot --template code-review --title "Review auth refactor"
tendril page handle my-page --handle harbor-watch --bio "Triages inbox updates"
```

## Choose a template

`tendril session templates` lists all session templates — **repo-scoped** templates in
`.tendriller/templates/` first (`scope: "repo"`), followed by workspace templates in
`templates/` (`scope: "workspace"`), and finally the built-in templates embedded in
`@tendriller/kit` / the standalone SEA binary (`scope: "builtin"`) — with descriptions and "choose for" hints. The starter ships:

| Template / Preset | Choose for |
| --- | --- |
| `session` | The default: implementation work of more than a few minutes; following or steering from another device |
| `session --preset chat` | Conversations the person mostly steers by talking; short sessions where tasks and charts are noise |
| `session --preset monitor` | Training runs, benchmarks, long builds, or deployments: the session mostly waits on a machine |
| `session --preset review` | Work that needs sign-off: migrations, deploys, PR reviews, risky or irreversible steps |
| `session --preset brief` | Research, investigation, or planning: a readable running summary to read later |

The built-in presets (`brief`, `chat`, `monitor`, `review`) live inside `templates/session/template.json` (and legacy `session-<preset>` names continue to resolve automatically). Pick the one that matches the conversation; when unsure, use `session`. Add your own variants for the kinds of work you do often (below).

## Start, update, end

```sh
# Session id is detected automatically from CLAUDE_CODE_SESSION_ID, CODEX_THREAD_ID,
# ANTIGRAVITY_CONVERSATION_ID, TENDRIL_SESSION, or --agent-session.
# Always choose a descriptive, distinct --handle for this session's agent:
tendril session start --handle auth-fixer --template session --title "Fix the login redirect" --goal "Users can sign in again"
# -> { page_url, open_url, slug, daemon, timings }; give the person open_url (it lands on page_url).

tendril session status "Running the auth tests" --phase working --progress 0.4
tendril session todo set '["Reproduce", "Fix the redirect", "Add a regression test"]'
tendril session todo start t2
tendril session todo done t1
tendril session point "The session cookie is dropped on the 302" --kind finding --severity P1 --file server/src/auth.ts
tendril session event "Regression test fails before the fix" --kind test --meta '{"suite":"auth"}'
tendril session data set verdict '{"status":"changes_requested","summary":"1 P1 auth cookie bug found","blockers":1}'
tendril session data set checks '[{"name":"vitest","status":"pass","detail":"10/10"},{"name":"e2e","status":"fail","detail":"1 failed"}]'
tendril session metric cpu 63 --unit %            # machine monitoring tile and sparkline
tendril session chart tests passed '[[1,40],[2,52]]' --title "Tests" --kind bar
tendril session artifact "PR #128" --url https://github.com/acme/app/pull/128 --kind pr
tendril session approval "Run the migration on staging?" --detail "Adds one nullable column"
tendril session ask "Keep the old endpoint for a week?" --options yes,no
tendril session ask "Checks to run?" --pick '[{"id":"unit","title":"Unit","selected":true},{"id":"e2e","title":"Browser E2E"}]' --multiple
tendril session ask "Release tag?" --input --placeholder "v0.4.0" --default "v0.4.0"
```

Pass `--qr` to `tendril session start` for an instant terminal QR code to open the page on your
phone. Lifecycle commands (`status`, `ask`, `approval`, `end`) also emit `OSC 7501` status updates
to TTY host terminals such as Rex, Ghostty, and Chronolog Desktop (disable with
`tendril config set oscStatus false`), and `tendril skill setup | status | remove | show` manages
the dynamic agent skill and fail-open hooks across Claude Code, Codex, Antigravity, OpenCode, Pi,
and Cursor. See [Seamless agentic DX & UX](AGENTIC_DX.md).

```sh

tendril session inbox                       # page messages you have not answered
tendril session reply --to <id> "Done: the redirect keeps the cookie now."
tendril session end --summary "Fixed and merged"   # final status, archive (unless pinned), release lease
```

Every command signs one operation through the shared `tendril agent run` client and returns
once it is stored locally; the page updates on every admitted device. From code, use the
same API directly:

```js
import { createCompanion } from './shared/helpers/session-companion.mjs';

const c = createCompanion(session);         // an attached page session
await c.status('Running tests', { phase: 'working' });
await c.todos.set([{ id: 'a', title: 'Reproduce', estimate: 1 }, { id: 'b', title: 'Fix', estimate: 3 }]);
await c.metrics.push('cpu', 42, { unit: '%' }); // batched: at most one operation per 5 s
await c.chart.series('tests', 'passed', [[Date.now(), 52]], { title: 'Tests', kind: 'bar' });
await c.notes.keyPoint('Chose SQLite over JSON state', { kind: 'decision' });
await c.log.event('Build passed', { kind: 'milestone' });
const pending = await c.inbox();             // [{ author, operationId, text, kind: 'chat'|'control'|'decision', … }]
await c.reply(pending[0], 'Paused after the current step.');
```

### What is stored where

The `session` topic is one deterministic `chronolog:sqlite` reducer
(`shared/helpers/session-companion.mjs`, bound to its topic on the page's log) with tables for status,
tasks, key points, events, chart series, artifacts, decisions, structured `data` (64 JSON
keys up to 16 KiB each), and `item_meta` (`severity`, `file`, or custom JSON metadata on
points, events, artifacts, and todos). Collections are bounded
(500 tasks, 200 points, the latest 1,000 events, 32 charts of 8 series with 1,000 points
each). The burn-down is derived from task history (created, done, removed), so replacing the
task list keeps scope changes visible. Links must be `http(s)` or in-page; anything else is
refused. Chat and quick actions are ordinary `agentMessage` operations on the
[agent request pipe](AGENT_REQUESTS.md), so every bridge and hook sees them the same way.

Who may write: any writer of the page may publish progress or tick a task done. Only a
member that is **not an agent** may decide an approval or question: the reducer refuses
`decide` from an agent (`ctx.can('agent')`), so an agent can never approve its own request.
The first decision in canonical order wins; a later one is rejected, not merged. A decision
and the chat message that tells the agent about it are one operation.

**Trust boundary for session page members:** Session hooks (`tendril session hook`) and
`tendril session wait` pass messages from **members of this page** into the running agent
session as requests, labelled with each sender's name (or handle / key alias) and page role
(`owner`, `admin`, `writer`, etc.). Because any admitted writer on a session page can issue
requests to the agent, **invite only trusted people** to a session page (or give observers
read-only access). When multiple members send conflicting requests, the agent sees who asked
for what and should clarify before acting.

High-frequency numbers are not heartbeats: `metrics.push` batches, and presence ("Agent
listening") is an ephemeral signal sent only by an actual waiter, never a durable record.

## Harness integration & pushing page messages into the session

Page messages reach the running session through each harness's native lifecycle hooks, with
agent cooperation for idle wake-ups. Qualify the actual route before telling the person
their messages will be handled unattended.

### Three-harness matrix

| Capability | Claude Code | Codex CLI (0.172+) | Antigravity (1.5+) |
| --- | --- | --- | --- |
| Repo hook config | `.claude/settings.json` | `.codex/hooks.json` | `.agents/hooks.json` |
| Session ID env / stdin | `CLAUDE_CODE_SESSION_ID` / `session_id` | `CODEX_THREAD_ID` / `session_id` | `ANTIGRAVITY_CONVERSATION_ID` / `conversationId` |
| Startup context injection | `SessionStart` (`hookSpecificOutput.additionalContext` + `CLAUDE_ENV_FILE`) | `SessionStart` (`hookSpecificOutput.additionalContext`) | `SessionStart` (`injectSteps[].systemMessage`) |
| Active-turn push | `UserPromptSubmit`, `PostToolUse` (10 s throttle) | `UserPromptSubmit`, `PostToolUse` (10 s throttle) | `PreInvocation` (before every model call; 8 s throttle after invocation 0) |
| Turn-end push (continue) | `Stop` (`decision: "block"`, guarded by `stop_hook_active`) | `Stop` (`decision: "block"`, guarded by `stop_hook_active`) | `Stop` (`decision: "continue"`, guarded by `continuationActive`) |
| Automatic close & lease release | `SessionEnd` (auto-archives & releases lease) | `SessionEnd` (auto-archives & releases lease) | No `SessionEnd` event — agent runs `tendril session end`; `Stop` (`fullyIdle`) trims TTL to 15 min |
| Idle push (between turns) | Background task `tendril session wait` (re-arm after each message) | Background `tendril session wait` or `consumers/codex-queue.mjs` | Non-daemon background `run_command` (`IsDaemon: false`) running `tendril session wait` (reactive wakeup; re-arm after each message) |
| Trust / prerequisites | Project hooks prompt once | Repo must be trusted in `~/.codex/config.toml` + approve repo hooks once | `.agents/hooks.json` loads automatically |

The `Stop` hook also holds an agent that [stays on a page](CONVERSATION_DELIVERY.md#stay-on-the-page)
(`tendril listen <slug> --stay`): it sends the agent back to listen, at most twice without a round in between.

Every hook reads stdin JSON, identifies the harness, attaches to the shared client for a
single bounded read when a session page is active, never blocks the session on failure
(prints nothing and exits `0`), and deduplicates delivered messages in
`.tendriller/sessions/`.

### Local vs. portable hook configs

- **Portable (recommended for repos committed to Git):**
  `tendril session install --harness all --portable` (or `tendril session hooks-config --harness all --portable`).
  Contains zero machine-specific paths; works for any team member who has `tendril` on
  `PATH` and ran `tendril workspace default <dir>`, and fails open silently for everyone else.
- **Local (pinned to one workspace path):**
  `tendril session install --harness claude --local` (or `tendril session hooks-config --harness claude`).
  Pins absolute `--workspace` and CLI paths for single-machine setups without `tendril` on `PATH`.
- **Eager page creation:** Pass `--eager` to `install` or `hooks-config` if you want
  `SessionStart` to create a companion page immediately for every session instead of letting
  the agent decide when real implementation work begins.

### Idle sessions (push while waiting for the person)

No hook runs while Claude Code, Codex, or Antigravity sits idle between turns. To stay
reachable while the person steers from another device:

1. Start `tendril session wait` as a background command (in Antigravity, specifically with
   `IsDaemon: false` so its exit triggers reactive wakeup).
2. While armed, `session wait` announces presence so the page shows **Agent listening** and
   holds its own PID-bound waiter lease so an `--on-demand` daemon stays alive until a
   message arrives or the wait times out.
3. When a page message arrives, `session wait` marks it delivered, prints it as JSON,
   releases its waiter lease, and exits — waking the harness for a new turn. Answer with
   `tendril session reply --to <id> "…"` and re-arm `tendril session wait` if the person
   is still stepping away.
4. When no waiter is armed, the page shows **Agent not listening** (or **Agent status
   unknown** if presence was never announced). For headless/unattended Codex queues or
   external Antigravity `agentapi` bridges, see `consumers/codex-queue.mjs`,
   `consumers/antigravity-bridge.mjs`, and [conversation delivery](CONVERSATION_DELIVERY.md).

**For receivers with their own durable checkpoints:** Run `tendril --page SLUG
session wait --replay-pending --timeout 30` to replay unanswered requests,
including ones a previous waiter marked delivered before its output reached
the receiver. This flag does not update the CLI’s delivered list. Keep the
request identity (application/history, author, and operation ID) and track
delivery separately from handling. A request remains replayable until it is
answered or gets a durable `done` receipt. Once a request is known at the
receiver, handle or acknowledge it before re-arming; otherwise the same
unanswered request can return immediately. A timeout is a normal idle result;
reattach with bounded backoff on a lost owner connection.

A returned message or a successful re-arm during an active turn does not prove
that process completion can start a new turn. Qualify the actual host using the
[two-request same-conversation rehearsal](CONVERSATION_DELIVERY.md#two-request-same-conversation-rehearsal)
before describing the route as unattended.

### Verified smoke evidence

Verified locally against all three installed harnesses (`claude` 2.1, `codex-cli` 0.172,
`agy` 1.5) and an isolated local Tendriller host:
- Fail-open with no workspace configured (`exit 0`, empty output across all 3 harnesses).
- `tendril workspace default` + `tendril session install --harness all --portable` from an
  unrelated Git repo.
- `tendril session start --idle-grace 2` auto-spawned `tendril agent run --on-demand`,
  published the page, wrote initial status, and registered 1 active lease; `tendril session end`
  released the lease and the on-demand daemon exited cleanly with zero lingering processes.
- Live headless runs (`claude -p`, `codex exec`, `agy -p`) executed all portable hooks
  (`SessionStart`, `UserPromptSubmit`/`PreInvocation`, `Stop`, and `SessionEnd` on Claude
  and Codex) and left zero leases and zero running daemons for one-off prompts.
- Unit tests: `tools/cli/test/companion.test.mjs`, `tools/cli/test/session-leases.test.mjs`.

### Quick actions

The page's **What are you doing?**, **Pause/Resume**, and **Stop** buttons send chat
messages with structured data (`{ kind: 'control', action }`). The delivered context tells
the agent what each means: answer briefly; finish the current step and wait; finish the
current step safely and stop. They are requests, not a kill switch: the agent decides at its
next step, and a running tool is not interrupted.

## Templates: volume production of pages

Templates can live in **your coding repository** (`.tendriller/templates/<name>/`, taking
precedence and committed alongside your code) or in **your workspace** (`templates/<name>/`):

```text
<repo>/.tendriller/templates/<name>/  repo-scoped bespoke templates (committed to Git; highest precedence)
templates/<name>/template.json        workspace template manifest (overrides built-ins)
@tendriller/kit/templates/<name>/     built-in starter templates embedded in @tendriller/kit and standalone SEA binaries
templates/<name>/domain.mjs …         page source: agent.mjs, setup.mjs, build.mjs,
                                      worker.mjs, page.mjs, index.html (omitted by an `extends` variant)
pages/<slug>/instance.json            an instance: template name, version, digest, templateRepo, params, session
pages/<slug>/dist/                    its build output (gitignored)
pages/<slug>/…, origin.json           a source page copied from a template (tendril page eject)
@tendriller/kit                       versioned UI, worker, media and build helpers templates import
```

A page's `domain.mjs` states what its page log reads: `definition` (the commands and queries),
`imports` (the pinned reducer sources), `topics` (the topic bindings: `module`, `export`,
`initialState`, `config`), `groups` (declared key groups) and `observations` (the results it
shares and the pages it follows, [INFORMATION_SHARING.md](INFORMATION_SHARING.md)). Its other exports are code the page's
own files import (a view function, a reducer source string). A page log ignores nothing it is
given: `tendril page new` and `tendril page init` fail with `DOMAIN_EXPORT_UNKNOWN`, naming the
export (or the field of a declaration) that no page log reads, such as
`pages/notes/domain.mjs exports 'seals', which page logs do not support`. A value that is data
(an object, a number, a flag) is never a helper, so it can only be refused.

An **instance** has no copied source. It always builds from its template, so a template fix
reaches every page made from it with one command. A **source page** owns its files for an app
you will keep editing by hand. `tendril page eject <slug>` turns an instance into a source
page. One agent, one key, and one shared `tendril agent run` serve every page; new instances
open by themselves.

### Manifest

```json
{
  "format": "tendriller-template/v1",
  "name": "session-monitor",
  "version": "1.0.0",
  "title": "Session machine monitor",
  "description": "Machine monitoring for long runs: live metrics, charts, a timeline and controls.",
  "extends": "session",
  "session": true,
  "choose": ["training runs, benchmarks, long builds or deployments"],
  "params": { "layout": { "type": "list", "default": ["now", "controls", "metrics", "charts", "timeline", "chat"] } },
  "page": { "name": "{{title}}", "icon": "📈", "themeColor": "#0b7285" }
}
```

`params` are typed (`string`, `number`, `boolean`, `list`, optional `enum`, `default`,
`required`, `description`). They reach the page in `configuration.json` (`params`) and fill
`{{param}}` placeholders in `index.html` (HTML-escaped). `page` sets the host page name
pattern, icon, and theme colour. `extends` merges params and page defaults from the base and
uses the base's source. `choose` tells agents when to pick the template.

### Commands

```sh
tendril template list [--repo .]                        # repo + workspace templates with descriptions and choose hints
tendril template show session [--repo .]                # digest, source folder and instances
tendril template new code-review --from session --repo . --title "Code review"
tendril template new triage --extends session-review --repo . --title "Incident triage"
tendril template new board --from notes                 # copy a workspace template's source to adapt

tendril page new standup --handle standup-scribe --template session-brief --param title="Daily standup"
tendril page new --handle auth-pilot --template session --agent-session "$CLAUDE_CODE_SESSION_ID"
tendril page sync-template --dry-run                    # which instances are behind their template
tendril page sync-template [--std-modules]              # rebuild, republish, upgrade changed reducer bindings (and optionally chronolog/* std modules)
```

`page new --template` creates the host page, writes the instance, creates the page's log (this
agent holds the page keys), builds and publishes in one call, and reports per-step
`timings`. It accepts the log settings of `tendril page init` (`--owner-grant`, `--paranoid`, `--access`).
A retry resumes the same page. `sync-template` compares each instance's recorded template
digest with the template's current files; it republishes the UI and, through the running
agent program, publishes any reducer import whose CAS hash changed (after a
QuickJS dry run).
Pass `--std-modules` to also diff and upgrade pinned `chronolog/*` standard modules to the
installed Chronolog version. Reducer changes must stay compatible with the data already in
the page: add columns and actions, never reinterpret existing rows.

Measured on the local release host (Node 22, laptop), `tendril session start` reports
`timings`: create about 0.4–0.5 s, `init` (creating the page's log) 0.7–1 s, build about 0.2 s,
and publish 2.5–3.5 s, so 3.3–5.4 s from the command to a published page. Publishing
dominates: every page uploads its own copy of the bundled runtime and page files (about
4 MB). The contrib cookbooks `run-a-session-companion-page`, `show-agent-progress`,
`monitor-a-run-from-the-session-page`, `steer-an-agent-session-remotely`, and
`produce-pages-from-templates` cover the components and choices.

## Turn it on in a repository

1. Run a short **grill-me pass** with the developer (above), scaffold 2–3 bespoke repo
   templates into `.tendriller/templates/` (`tendril template new <name> --from session --repo .`),
   and verify them visually in Chromium at desktop and phone widths.
2. Install the portable hooks once and commit them with `.tendriller/templates/`:

   ```sh
   tendril session install --harness all --portable
   ```

3. Paste this universal snippet into the repository's `AGENTS.md` (and `CLAUDE.md` if separate),
   listing your repo's bespoke templates:

```md
## Session pages (Tendriller)

This repository includes bespoke session templates in `.tendriller/templates/` and portable
Tendriller session hooks (`.claude/settings.json`, `.codex/hooks.json`, `.agents/hooks.json`).
They fail open silently if `tendril` or a default workspace (`tendril workspace default <dir>`)
is not configured on the machine.

- **When:** A one-off question or quick edit gets no page (and starts no daemon). When real
  implementation work begins (several steps, minutes or longer), or whenever the user asks,
  choose a descriptive, distinct `--handle` for this session (never a generic placeholder like
  `personal-agent` or `agent`) and prefer a matching repo template from `tendril session templates`:
  `tendril session start --handle <distinct-handle> --template <name> --title "<task>" --goal "<one sentence>"`
  and share the returned URL (`open_url` / `page_url`).
- **Auto-managed client:** `tendril session start` automatically reuses any running
  `tendril agent run` or spawns a shared `--on-demand` client that exits once all sessions
  release their leases.
- **Keep it current:** `tendril session status`, `todo set|start|done`,
  `point --kind decision|finding|risk [--severity P0|P1|P2] [--file path]`,
  `event --kind milestone|test|commit`, `data set verdict|checks <json>`,
  `artifact --url`, `metric`, and `approval "…"` before risky or irreversible steps.
- **Push & replies:** During an active turn, page messages arrive via native harness hooks
  (`PostToolUse`/`PreInvocation`/`Stop`). Answer each with `tendril session reply --to <id> "…"`.
  When the user wants to steer while you are idle, run `tendril session wait` as a
  non-daemon background task (`IsDaemon: false` in Antigravity) and re-arm it after each message.
- **Close cleanly:** Always run `tendril session end --summary "…"` when work finishes
  (archives the page unless pinned and releases the daemon lease immediately; critical in
  Antigravity which has no `SessionEnd` hook).
```

## Verify the experience

Exercise the page at desktop width and at 390 px, light and dark: the tab bar (Now, Tasks,
Activity, Chat) with Back, deep links (`#tasks`, `#decision-<id>`, `#todo-<id>`), keyboard
reach of every control and chart readout, chat and a decision while offline (they save on the
device and sync later), reload persistence (the last snapshot paints first), and convergence
both ways: the agent sees the page's chat in `tendril session inbox` and the page shows the
agent's status, tasks, and charts.

## Fork an existing page

Use `tendril page fork SOURCE NEW-SLUG` when an experiment should begin from an
existing page’s current data. A fork keeps Chronolog ancestry and receives its own
page policy and key. Template instances retain their template and parameters but
never reuse the source’s agent-session identity. See [Page forks](PAGE_FORKS.md)
for optional parent notices, following parent changes and selective merges.
