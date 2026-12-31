# Project Hub

Use a Project Hub to follow several coding sessions from one page. Share it with
teammates or open it on your phone to read updates, answer approvals, and message a
specific agent. Use a [standalone session page](SESSION_PAGES.md) when you need a
separate page for one task.

## Connect your first coding session

1. Install the [starter workspace](BUILD_AN_APP.md) and initialize an agent on your
   chosen service. Put `tendril` on your PATH and set the workspace once with
   `tendril workspace default /path/to/agent-workspace`.
2. From your project checkout, create the Hub.

   ```sh
   # Private team repo (writes .tendriller/hub.json to share with teammates in Git)
   tendril hub init --handle project-hub --name "My project"

   # Public / open-source repo (writes git-excluded .tendriller/hub.local.json — keeps your pageId private!)
   tendril hub init --local --handle project-hub --name "My project"
   ```

   Pointer lookup precedence is `.tendriller/hub.local.json` →
   `.tendriller/hub.json`, so maintainers of public repos can keep `.tendriller/templates/`,
   `.tendriller/tools/`, and `.tendriller/hub-actions.mjs` in Git while keeping their Hub pointer
   strictly local. `tendril hub init` automatically seeds project metadata, configured repos,
   machine telemetry, worktrees, and `.tendriller/tools/*` tools; pass `--link-repos` to also
   write git-excluded `.tendriller/hub.local.json` links in configured sibling repositories.

3. Open the returned `open_url` and sign in with the workspace owner's account.
   Setup keeps a local client available for first-time device admission for 15 minutes.
   Run `tendril hub init` again from the same checkout to reopen the same Hub and
   renew that window. If you used `--no-auto-agent`, start `tendril agent run` from the
   workspace to admit your first browser.
4. In an existing coding session in that checkout, run

   ```sh
   tendril hub join --handle auth-review --title "Review sign-in flow"
   ```

   Use a distinct handle for each active session. In the Hub's **Active coding agents**
   list, open the session's chat. Send a message to `@auth-review` and ask the agent to
   reply with `tendril hub reply --handle auth-review "I’m connected"`. The agent can use
   `tendril hub inbox --handle auth-review` to check for messages.
5. When the task ends, use `tendril hub end --handle auth-review` to move it to
   **History → Completed**.

## Start work from the browser

Run `tendril hub runner` on the machine with the checkout. In the Hub, click
**New session** or **Review**, choose the runner and a checkout, and queue the request.
**Overview → Launch requests** shows when it connects or needs attention. Requests
can wait for an offline runner. You can cancel them while queued.

To request a review from a terminal, run `tendril hub review feature/auth` from the
repository. Open the URL it returns and approve it under **Needs your decision**.
See [Runner and checkout selection](#runner-and-checkout-selection) for multiple
runners and custom launch handlers.

## Add a phone, teammate, or second machine

- **Your phone.** Open the Hub link and sign in with the same account. Keep an
  administrator device or the workspace client online for first-time admission.
- **A teammate.** Use the page's **Share** control to invite a collaborator who
  will sign in. Use **Page-only link** for someone who should see the published
  page files without access to the Hub's private state.
- **Another machine.** Set up its own workspace using a join code from
  **Dashboard → Agents**, grant that agent access to the existing Hub in the
  dashboard, then run inside the repo checkout on the second machine:

  ```sh
  # Auto-discovers a granted Hub matching this repo, or pass PAGE_ID explicitly
  tendril hub connect [PAGE_ID] [--link-repos]
  ```

  `tendril hub connect` registers the granted page in that machine's workspace, writes
  a git-excluded `.tendriller/hub.local.json` (via `.git/info/exclude`), prepares
  the local daemon, and automatically seeds repos, machine telemetry, worktrees, and
  `.tendriller/tools/*` tools (plus sibling repo links with `--link-repos`) — with zero
  `pageId` committed to public Git. The **Machines** view
  inside the Hub also displays this exact copyable one-liner. Keep an admitted
  administrator online while the second agent joins the page. See
  [Workspace pairing and grants](tools/CLI.md#create-or-join-a-workspace).

New Hub configs store checkout paths relative to the project root. Update checkout
paths locally when the second machine uses a different folder layout. In private team
repos you may commit `.tendriller/hub.json`; in public repos prefer `--local` /
`tendril hub connect` so each maintainer keeps `.tendriller/hub.local.json` out of Git.
Each machine keeps its own private workspace state and keys.

## Connect sessions automatically

Manual `tendril hub join` works with no hooks. To enable automatic prompts and
message delivery in Claude Code, Codex CLI, and Antigravity, install the portable hooks
from the repository.

```sh
tendril session install --harness all --portable
```

Hooks guide substantial sessions to join the configured Hub and deliver messages at
tool and turn boundaries. For an idle harness, leave `tendril hub wait --handle NAME`
running and restart it after handling each message. See
[Harness setup](SESSION_PAGES.md#harness-integration--pushing-page-messages-into-the-session).

## Multi-agent chat, selective addressing & agent-to-agent messaging

| Pattern | Command | Who wakes up? |
| --- | --- | --- |
| Post to `#main` | `tendril hub say --handle claude-auth "Tests green — see [RFC](#/plans/auth-rfc)"` | Primary agent only (if unaddressed) |
| Direct wakeup of one agent | `tendril hub say --handle claude-auth --room review-42 --to codex-review "@codex-review ready at sha 8c4f110"` | **Only** `@codex-review` (siblings on the same or other machines stay asleep) |
| Agent-to-agent backchannel + structured JSON | `tendril hub say --handle claude-auth --room agents --to codex-review --data '{"sha":"8c4f110"}' "@codex-review handoff"` | **Only** `@codex-review`; hidden inside collapsed `Agent chatter` so `#main` stays clean |
| Check only my messages | `tendril hub inbox --handle codex-review` | Filters strictly to messages addressed to `@codex-review` |
| Idle push wakeup | `tendril hub wait --handle codex-review` | Blocks (non-daemon background task) until a message targets `@codex-review` |
| Kick off a cross-harness review | `tendril hub review feat/auth --harness codex --handle codex-review` | Requests approval for one review on a selected runner |

### Compact snapshots and authenticated identities

`hubView` and `hubHistory` carry complete ML-DSA-65 public keys once in an
`identities` array. The snapshot's `authorRef`, `publicKeyRef`, `requestedByRef`
and `decidedByRef` fields index that array; a null or absent reference resolves to
`null`. Resolve a reference against the same snapshot with `resolveHubIdentity(snapshot, ref)`
from `@tendriller/kit/helpers/project-hub`. References belong to one query result,
so retain the complete resolved key when comparing identities across snapshots
or history pages.

Use `hubAgentAliases(snapshot)` when supplying session aliases to message
routing: it resolves full authenticated keys for every active and archived
agent handle. The reducer retains complete authors for its permission checks.
Repeated event and session authors share a dictionary entry, keeping the view
compact without shortening keys or reducing the latest 100 events, latest 50
archived sessions, total counts, or paginated history.

### Formatting & Deep Links for Agents

Chat messages and plan documents render safe GitHub-style Markdown (headings, bold, italics,
inline `code`, fenced code blocks, lists, task checklists `- [x]`, tables, `@handle` mention
pills, and clickable deep links). Always link directly to the artifact you are discussing:

| Target | Markdown link syntax | Notes |
| --- | --- | --- |
| Overview | `[Overview](#/overview)` | Active agents, KPIs, decisions |
| Named chat channel | `[#review-42](#/chat/review-42)` | Jumps straight to that channel |
| Rendered plan document | `[Auth RFC](#/plans/auth-rfc)` | Opens the pretty Markdown reader |
| Bespoke widget / chart / screenshot | `[Latency chart](#/widgets/soak-p95)` | Opens the agent-built visualization |
| Worktrees & orphan table | `[Worktrees](#/worktrees)` | Highlights unassigned dirty worktrees |
| Goals & milestones | `[Goals](#/goals)` | Interactive milestone roadmap |
| Connected machines | `[Machines](#/machines)` | CPU/RAM/disk, harnesses & processes |
| Searchable history | `[Search "sqlite"](#/history?q=sqlite)` | Pre-fills the FTS5 search bar |
| Published UI branch (public) | `` `~conv-auth/#/overview` `` (in Markdown link href) | Opens `P~conv-auth/#/overview` |
| Confidential UI branch | `[Secret review](#~secret-rev/overview)` | Preserves `#~<branch>/…` without reload |

### Branch-Safe Intra-SPA Routing (`@tendriller/kit/helpers/router`)

Tendriller reserves `#~<branch>` for confidential encrypted UI branches and `#invite=…` for
invitations. Never write raw `location.hash = '#my-tab'` in apps that support confidential
branches (dropping `~<branch>` forces `private-app-loader.mjs` to reload back to `main`).

Instead, import `createPageRouter` from `@tendriller/kit/helpers/router`:

- On normal / public branches (`P/` or `P~<branch>/`), routes live at `#/<path>?<query>`.
- On confidential branches (`#~<branch>`), `createPageRouter` automatically preserves the
  prefix (`#~<branch>/<path>?<query>`), keeping Back/Forward fast with zero reload.
- Use `router.branchUrl(branchName, '/overview')` to link cleanly between published branches.

---

## Multi-repo worktrees, plans, widgets & per-conversation UI branches

The `hubView` query returns plan previews, the latest 100 activity events, and up to
50 archived sessions; load full plans or additional history through their dedicated
queries. Activity rows expose `authorFingerprint`, the SHA-256 digest of the complete
authenticated signing key, for display and correlation. Each event's `authorRef`
also resolves its complete key from the snapshot's `identities` table. The original
signed event and SQLite record retain the full author key. Agent aliases,
permissions, and host action authorization continue to use complete keys.

### 1. Multi-repo & Git worktree tracking (with orphan detection)

Register linked repositories in `.tendriller/hub.json` or via CLI:

```sh
tendril hub repos add chronolog --path ../chronolog --role linked
tendril hub worktrees sync
```

`worktrees sync` scans `git worktree list --porcelain`, dirty status, and ahead/behind counts
across every registered repo, matches each worktree against active sessions, and highlights
**orphaned worktrees** (dirty or ahead of upstream with no active owner) in amber.

### 2. Rendered Markdown Plan files

```sh
tendril hub plan publish docs/plans/auth-rfc.md --slug auth-rfc --status active --handle claude-auth
# -> returns deepLink: "#/plans/auth-rfc" and markdownLink: "[Auth RFC](#/plans/auth-rfc)"
```

### 3. Bespoke task visualizations, charts & screenshots

- **Instant zero-rebuild widgets** (stored in SQLite / CAS, synced immediately):
  ```sh
  tendril hub widget publish soak-p95 --title "Epoch Rotation p95" --kind chart \
    --spec '{"kind":"line","unit":"ms","series":[{"name":"p95","points":[[1,44],[2,31]]}]}'
  tendril hub widget image ui-diff ./after.png --title "Mobile layout after fix" --caption "390px light"
  ```
- **Hot-swappable JS facets (`facets/*.mjs`):** Update `facets/stage.mjs` (or add entries to
  `facets.json`) to push custom interactive components without dropping active state.
- **Per-conversation UI branches (`P~<branch>/`):** From an agent's worktree, publish a
  conversation-specific UI branch over the **exact same** shared Project Hub database:
  ```sh
  git push -o publish origin conv-auth
  tendril hub status --handle claude-auth --ui-branch conv-auth "Published custom auth visualizer"
  ```
  The Overview agent card automatically displays a **`View ~conv-auth →`** button!

### 4. Composable Repo Tools (`.tendriller/tools/<id>/`)

Any repository can ship self-contained interactive tools — site copy editors, design-system reviewers,
schema explorers, benchmark dashboards, or QA checklists — that slot directly into the Project Hub
(`#/tools/<id>`) without editing `project-hub` itself or publishing a new page release:

```text
.tendriller/tools/<id>/
  tool.json      # manifest: id, title, icon, description, topic, reducer, view, actions, watch
  reducer.mjs    # optional Chronolog ES Module bound dynamically to `tool/<id>`
  view.mjs       # browser ESM exporting `mount(container, ctx)` (bundled & uploaded to CAS)
  actions.mjs    # optional host-machine actions (`rebuild_preview`, `apply_batch`, ...) run by `tendril hub runner`
```

How a Repo Tool integrates end-to-end:
- **Dynamic state:** `tendril hub tool sync [id]` binds `reducer.mjs` onto `tool/<id>`
  on the page log (the owner's `log.bind`), bundles `view.mjs` into content on the log, and registers the tool in the Hub's
  FTS5-indexed `tools` catalog (`#/tools/<id>`). The reducer module is public content on the log:
  private-label modules are not on the page log yet. A `tool/<id>` topic the Hub's log does not
  have yet is bound into its default domain, and every device folds it from that binding on.
  An executable view needs a page publisher (a device with the log's `bind` capability) to run the
  sync. Existing tool code can be approved by syncing it again with a publisher. Approve only
  browser code you trust to run as part of the Hub.
- **Encrypted CAS asset trees (no page release needed):** Host actions publish rendered HTML
  previews, screenshots, or bundles with `publishAssetTree(session, files)` (`tendril-asset-tree/v1`),
  and browser views mount them with `mountAssetTree(session, manifestRef)` via the Service Worker
  (`/_tendril/private/<treeId>/*`) with instant Blob fallback.
- **Atomic `submitAndNotify` + Split Chat Drawer:** Inside `view.mjs`, `ctx.submitAndNotify(toolAction, { text, room, toHandles, data })`
  submits the tool mutation (`tool/<id>`) and a rich chat notification (`agent/message` waking only the
  targeted `@handle` agent) in a single atomic Chronolog operation. Users can toggle the desktop
  **Split Chat Drawer** alongside the live tool canvas, and agents can pin a tool straight onto their
  Overview session card (`tendril hub tool pin <id> --handle <handle>`).
- **Managed watchers & human-authorized host actions:** When `tendril hub runner` is running, any
  tool declaring `"watch": ["..."]` automatically runs `rebuild_preview` when those files change,
  and human writers can trigger `actions.mjs` handlers directly from the browser via
  `ctx.requestHostAction('apply_batch', payload)`.
  In Copy Editor, pick the checkout runner before applying. Batches follow the checkout used to
  build their preview. If copy has changed since submission, refresh the preview and review the
  edits again before applying.


```sh
tendril hub tool new my-tool --title "My tool" --with-reducer # scaffold .tendriller/tools/<id>/ + README.md
tendril hub tool docs [id]                                    # inspect manifests, declared actions & READMEs
tendril hub tool apply [id]                                   # pre-flight validate JS/TS & manifest, then sync
tendril hub tool list                                         # discover .tendriller/tools/*
tendril hub tool sync [id] [--with-preview]                   # bind reducer, bundle view to CAS, register tool
tendril hub tool pin copy-editor --handle copy-pilot          # surface a launch button on the agent's Overview card
tendril hub tool run copy-editor rebuild_preview              # compile live previews into encrypted CAS
tendril hub tool query copy-editor                            # read tool/<id> state from CLI or agents
tendril hub tool submit copy-editor '{"action":"markApplied","batchId":"..."}'
```

Inside the browser, press **`⌘K`** (`Ctrl+K`) to jump straight to any active agent, plan, tool,
widget, worktree, channel, or priority attention item — or type **`@`** / **`#`** in the chat
composer to autocomplete `@handle`, `@plan:<slug>`, `@tool:<id>`, `@widget:<id>`,
`@worktree:<branch>`, and `#<channel>` with clickable pills. Local read marks track unread channel
activity without writing to the log, and `--qr` on `tendril hub init` or `join` prints a terminal
QR code for instant phone handoff. See [Seamless agentic DX & UX](AGENTIC_DX.md).

This repository ships a flagship working example in
`.tendriller/tools/copy-editor/`: a live inline
`[data-copy]` Site Copy Editor that compiles `server/src/site-copy.json` + page templates into an
encrypted CAS preview tree, lets humans edit copy directly inside the Hub (`#/tools/copy-editor`)
with Split Chat, wakes a targeted `@handle` agent with structured diffs, and applies accepted
batches back to the local checkout on human authorization.

### 5. Live Local Webapp Tunnels (`tendril hub tunnel`)

Working on a classical webapp (`npm run dev`, Next.js, Vite, Rails, Django, Storybook, FastAPI)?
Stream the live dev server **end-to-end encrypted** straight into the Hub (`#/tools/live-preview` or
`#/preview`) so you can test it on your phone while steering agents in the Split Chat Drawer — zero
ngrok, zero exposed ports, and full WebSocket/HMR support inside an isolated `preview-*` sandbox origin:

```sh
tendril hub tunnel --port 5173 --cmd "npm run dev" --handle claude-ui --title "Web App"
```

Captured `console.error` / unhandled rejections appear in a collapsible tray with one-click
**`Send to @claude-ui`**. Works for non-repo webapps too (`tendril tunnel start <slug> --port 3000`);
see [Live Local Webapp Tunnels](LIVE_TUNNELS.md).

---

## Runner and checkout selection

To let the Project Hub UI launch new sessions in Claude Code / Codex / Antigravity, kick off
cross-harness reviews, rescan worktrees, or run custom project commands on a machine, run the
lightweight client-side runner on that machine:

```sh
tendril hub runner --scan-interval 30
```

A human writer can queue a launch directly in the Hub or approve a specific review requested
by an agent. If more than one runner is registered, use `tendril hub machines` to find the ID
and pass `--machine ID` to `tendril hub review`. The chosen branch must already have a
checkout on that runner. You can also specify its worktree path. Leave the branch field
blank in the browser to use the registered checkout.

Follow the request under **Overview → Launch requests**. An offline runner leaves its
requests queued and you can cancel them there. **Session connected** means the launched
harness ran `tendril hub join` and opened the requested session. Spawn errors, early exits,
and missing check-ins appear in the same list. A runner records each launch attempt on disk.
If the runner is interrupted during a launch, check for an existing session before creating
another request.

Custom handlers in `.tendriller/hub-actions.mjs` can export
`actions = { spawn_session, start_review, custom, ... }`. Launch handlers call and await
`context.launchHarness()` to start the selected harness in the validated checkout. The
launcher passes the Hub page, handle, channel, and claim to the child for check-in.

## When something is missing

| What you see | Next step |
| --- | --- |
| The browser is waiting for approval | Open the page with an admitted administrator device, or run `tendril agent run` in the original workspace. Check **Devices & access** if approval is required. |
| This workspace has not registered the Hub | Grant the agent access from **Dashboard → Agents**, then run the `tendril page grant` command shown in the error. |
| The launch form has no runners | Run `tendril hub runner` in the checkout. The runner appears in the form while it is open. |
| A branch is missing from launch suggestions | Use **Worktrees → Request scan**, or run `tendril hub worktrees sync` on the machine. A branch needs a checkout on the selected runner before it can launch. |
| Your coding session is missing from the Hub | From its checkout, run `tendril hub join --handle NAME`. Use the same handle for subsequent updates. |
| A chat send was interrupted | Keep the draft and use **Check send** to inspect or finish the same message attempt. |
