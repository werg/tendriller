# Session pages and page templates

A **session page** is a Tendriller page for one agentic session: one Claude Code session,
Codex thread or other agent conversation. While the agent works, the page shows what is
happening now, the key points, a task list with a burn-down, a timeline, charts, machine
metrics, artifacts and the decisions waiting for the person. The person can chat (text or
voice) with the running session from any device, answer its questions, approve or deny a
risky step, or ask it to pause, stop or report what it is doing.

Session pages are produced in volume from **templates** kept in the agent's workspace
repository. This guide covers both.

## When to create a session page

| Situation | Page? |
| --- | --- |
| A one-off question, a short explanation, a single small edit | No page |
| Real implementation work starts: several steps, minutes or longer, tests to run | Yes, at the start of implementation |
| The person asks for a page, a dashboard or a way to follow along | Yes, now |
| The person wants to steer from their phone or step away | Yes, and keep a waiter running (below) |
| The same session resumes later | Reuse its page (`tendril session start` resumes it) |

Do not create a page for every message. Create it when the work begins, give the person its
URL in your reply, and keep it current as you go. When the session ends, archive it
(`tendril session end`) unless the person pinned it to keep it.

## Choose a template

`tendril session templates` lists the session templates with a description and "choose for"
hints. The starter ships:

| Template | Choose for |
| --- | --- |
| `session` | The default: implementation work of more than a few minutes; following or steering from another device |
| `session-chat` | Conversations the person mostly steers by talking; short sessions where tasks and charts are noise |
| `session-monitor` | Training runs, benchmarks, long builds or deployments: the session mostly waits on a machine |
| `session-review` | Work that needs sign-off: migrations, deploys, PR reviews, risky or irreversible steps |
| `session-brief` | Research, investigation or planning: a readable running summary to read later |

The variants are manifest-only templates that extend `session` with a different component
layout. Pick the one that matches the conversation; when unsure, use `session`. Add your own
variants for the kinds of work you do often (below).

## Start, update, end

```sh
# When implementation starts (the session id comes from CLAUDE_CODE_SESSION_ID, TENDRIL_SESSION or --agent-session):
tendril session start --template session --title "Fix the login redirect" --goal "Users can sign in again"
# -> { page_url, open_url, slug, timings: { create, init, build, publish, total } }; give the person open_url (it lands on page_url).

tendril session status "Running the auth tests" --phase working --progress 0.4
tendril session todo set '["Reproduce", "Fix the redirect", "Add a regression test"]'
tendril session todo start t2
tendril session todo done t1
tendril session point "The session cookie is dropped on the 302" --kind finding
tendril session event "Regression test fails before the fix" --kind test
tendril session metric cpu 63 --unit %            # machine monitoring tile and sparkline
tendril session chart tests passed '[[1,40],[2,52]]' --title "Tests" --kind bar
tendril session artifact "PR #128" --url https://github.com/acme/app/pull/128 --kind pr
tendril session approval "Run the migration on staging?" --detail "Adds one nullable column"
tendril session ask "Keep the old endpoint for a week?" --options yes,no

tendril session inbox                       # page messages you have not answered
tendril session reply --to <id> "Done: the redirect keeps the cookie now."
tendril session end --summary "Fixed and merged"   # final status, then archive (unless pinned)
```

Every command signs one operation through the running `tendril agent run` and returns once it
is stored locally; the page updates on every admitted device. From code, use the same
API directly:

```js
import { createCompanion } from './shared/helpers/session-companion.mjs';

const c = createCompanion(session);         // an attached page session or an ApplicationSession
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
(`shared/helpers/session-companion.mjs`, pinned in `$reducers`) with tables for status,
tasks, key points, events, chart series, artifacts and decisions. Collections are bounded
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

High-frequency numbers are not heartbeats: `metrics.push` batches, and presence ("Agent
listening") is an ephemeral signal sent only by an actual waiter, never a durable record.

## Remote control: getting page messages into the session

Page messages reach the session through the host's own mechanism. Qualify the actual route
before telling the person their messages will be handled unattended.

### Claude Code

`tendril session hooks-config` prints a `.claude/settings.json` block for this workspace
(absolute paths, so it works from any repository). Merge it into the project's or the user's
settings:

| Hook | What it does |
| --- | --- |
| `SessionStart` (`startup\|resume\|clear\|compact`) | Records the session, exports `TENDRIL_WORKSPACE` and the workspace's `node_modules/.bin` on `PATH` through `CLAUDE_ENV_FILE`, and adds context: the template list and the rules above, or, when the session already has a page, its URL and any unanswered page messages. `--eager` creates the page immediately |
| `UserPromptSubmit` | Adds new page messages to the context of the person's next prompt |
| `PostToolUse` | Adds new page messages after a tool call, at most one check every 10 s, so a message sent during a long turn arrives at the next tool boundary |
| `Stop` | When new page messages arrived during the turn, blocks the stop once with those messages as the reason, so Claude keeps working on them |
| `SessionEnd` | Writes the final status and archives the page (unless pinned; add `--keep` to the command to skip) |

`CLAUDE_CODE_SESSION_ID` identifies the session in every Bash call, so plain
`tendril session status "…"` finds the right page without flags. Each hook attaches to the
running agent program for one read, never blocks the session on failure (it prints nothing
and exits 0), and records which messages it delivered in `.tendriller/sessions/`.

**Idle sessions.** No hook runs while Claude Code waits for the person at its prompt. To
keep listening, run `tendril session wait` as a background task: it blocks until a new page
message arrives, prints it and exits, and Claude Code re-invokes the model when a background
task finishes. Run it again after handling each message. While it waits it announces
presence, so the page shows **Agent listening**; when it exits the page shows **Agent not
listening**, and with no announcement at all **Agent status unknown**. This works only while the Claude Code process is
open. Claude Code's research-preview *channels* (an MCP server that pushes events into a
running session) would remove the need to re-arm a waiter; they require launch flags and
are not used here.

**Verify it** with the [two-request rehearsal](CONVERSATION_DELIVERY.md#two-request-same-conversation-rehearsal):
send a page message during a running turn (arrives after the next tool call), one at turn end
(the Stop hook continues the turn), and one while idle with `tendril session wait` armed (a
new turn starts). Then stop the waiter and confirm the page stops showing "Agent listening".

Rehearsed for this release against a real headless Claude Code session (`claude -p` with
these hooks): a message sent before the turn arrived with the prompt and one sent
25 seconds into the running turn arrived at a later tool boundary; both were answered with
`session reply`, and the page showed the replies. The background waiter woke on a page
message within a second and the page showed **Agent listening** while it was armed. The
`Stop` hook blocked once for a message that arrived during the turn and stayed silent on
the continuation (`stop_hook_active`).

### Codex, Antigravity and others

Use the existing bridges with the session page as one of their `--pages`:
`consumers/codex-queue.mjs` steers the active Codex turn and queues idle work;
`consumers/antigravity-bridge.mjs` delivers through `agentapi`. Both read the same
`agentMessage` feed and expect a reply whose `inReplyTo` names the original message, which is
what `tendril session reply` writes. See [conversation delivery](CONVERSATION_DELIVERY.md).

### Quick actions

The page's **What are you doing?**, **Pause/Resume** and **Stop** buttons send chat messages
with structured data (`{ kind: 'control', action }`). The delivered context tells the agent
what each means: answer briefly; finish the current step and wait; finish the current step
safely and stop. They are requests, not a kill switch: the agent decides at its next step,
and a running tool is not interrupted.

## Templates: volume production of pages

A workspace keeps its templates next to its pages:

```text
templates/<name>/template.json      manifest (below)
templates/<name>/domain.mjs …       page source: agent.mjs, setup.mjs, build.mjs,
                                    worker.mjs, page.mjs, index.html (omitted by an `extends` variant)
pages/<slug>/instance.json          an instance: template name, version, digest, params, session
pages/<slug>/dist/                  its build output (gitignored)
pages/<slug>/…, origin.json         a source page copied from a template (npm run page:new, page eject)
@tendriller/kit                     versioned UI, worker, media and build helpers templates import
```

An **instance** has no copied source. It always builds from its template, so a template fix
reaches every page made from it with one command. A **source page** owns its files for an app
you will keep editing by hand. `tendril page eject <slug>` turns an instance into a source
page. One agent, one key and one `tendril agent run` serve every page; new instances open by
themselves.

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
pattern, icon and theme colour. `extends` merges params and page defaults from the base and
uses the base's source. `choose` tells agents when to pick the template.

### Commands

```sh
tendril template list                                   # with descriptions and choose hints
tendril template show session                           # digest, source folder and instances
tendril template new triage --extends session-review --title "Incident triage"
tendril template new board --from notes                 # copy a template's source to adapt

tendril page new standup --template session-brief --param title="Daily standup"
tendril page new --template session --agent-session "$CLAUDE_CODE_SESSION_ID"   # slug and title from the session
tendril page sync-template --dry-run                    # which instances are behind their template
tendril page sync-template [--std-modules]              # rebuild, republish, upgrade changed $reducers (and optionally chronolog/* std modules)
```

`page new --template` creates the host page, writes the instance, creates the genesis (this
agent holds the page keys), builds and publishes in one call and reports per-step
`timings`. It accepts the genesis options of `npm run init` (`--authority`,
`--admission-schedule`, `--seals`, `--signal-policy`, `--snapshot-trust`,
`--min-client-version`, `--owner-grant`).
A retry resumes the same page. `sync-template` compares each instance's recorded template
digest with the template's current files; it republishes the UI and, through the running
agent program, publishes any unsealed `$reducers` import whose CAS hash changed (after a
QuickJS dry run), skipping topics and pinned imports locked by `$seals` (`blockedBySeals`).
Pass `--std-modules` to also diff and upgrade pinned `chronolog/*` standard modules to the
installed Chronolog version. Reducer changes must stay compatible with the data already in
the page: add columns and actions, never reinterpret existing rows.

Measured on the local release host (Node 22, laptop), `tendril session start` reports
`timings`: create about 0.4–0.5 s, genesis and initialization 0.7–1 s, build about 0.2 s and
publish 2.5–3.5 s, so 3.3–5.4 s from the command to a published page. Publishing dominates:
every page uploads its own copy of the bundled runtime and page files (about 4 MB). The
contrib cookbooks `run-a-session-companion-page`, `show-agent-progress`,
`monitor-a-run-from-the-session-page`, `steer-an-agent-session-remotely` and
`produce-pages-from-templates` cover the components and choices.

## Turn it on in a repository

Paste this into the repository's `CLAUDE.md` or `AGENTS.md`, adjusting the workspace path:

```md
## Session pages (Tendriller)

This project uses a Tendriller workspace at ~/agent for session companion pages.
- A one-off question gets no page. When real implementation work starts (several steps,
  minutes or longer), or when I ask, run
  `tendril --workspace ~/agent session start --template <session|session-chat|session-monitor|session-review|session-brief> --title "<task>" --goal "<one sentence>"`
  and give me the page URL. `tendril --workspace ~/agent session templates` explains each template.
- Keep it current while you work: `session status`, `session todo set|start|done`,
  `session point --kind decision|finding|risk`, `session event --kind milestone|test|commit`,
  `session artifact --url`, `session metric` for long runs.
- Ask with `session approval "…"` before risky or irreversible steps and wait for my decision.
- Messages I send from the page arrive in your context; answer each with
  `session reply --to <id> "…"`. If I say I am stepping away, keep `session wait` running in the background
  and run it again after each message.
- When the work is finished, run `session end --summary "…"` (it archives the page unless I pinned it).
```

For Claude Code, also merge the output of `tendril --workspace ~/agent session hooks-config`
into `.claude/settings.json`, and keep `tendril agent run` running in the workspace (a
systemd/launchd unit from `deploy/` or a terminal).

## Verify the experience

Exercise the page at desktop width and at 390 px, light and dark: the tab bar (Now, Tasks,
Activity, Chat) with Back, deep links (`#tasks`, `#decision-<id>`, `#todo-<id>`), keyboard
reach of every control and chart readout, chat and a decision while offline (they save on the
device and sync later), reload persistence (the last snapshot paints first), and convergence
both ways: the agent sees the page's chat in `tendril session inbox` and the page shows the
agent's status, tasks and charts.

## Fork an existing page

Use `tendril page fork SOURCE NEW-SLUG` when an experiment should begin from an
existing page’s current data. A fork keeps Chronolog ancestry and receives its own
page policy and key. Template instances retain their template and parameters but
never reuse the source’s agent-session identity. See [Page branches](PAGE_BRANCHES.md)
for optional parent notices, following parent changes and selective merges.
