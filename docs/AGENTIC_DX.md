# Seamless Agentic DX & UX

Tendriller combines post-quantum local-first Chronolog state, Wasm OS, and E2EE tunnels with
ergonomic agentic protocols and interactive UI primitives inspired by the best ideas from
modern terminal multiplexers (**Rex**) and multiplayer browser agent workspaces (**Pi Roam**).

---

## 1. Program Status (`OSC 7501`) & Program Resume (`OSC 7577`)

### Inside Chronolog Desktop & Wasm OS
`@tendriller/kit/helpers/terminal-osc`, `@tendriller/kit/helpers/terminal-program`, and
`@chronolog/wasm-os/terminal-protocols` implement the open **Program Status Protocol (OSC 7501)**
and **Program Resume Protocol (OSC 7577)** alongside `OSC 133;A` prompt-boundary markers:

- **Live semantic states:** `idle`, `working` (with optional `progress=0..100`), `blocked`
  (`kind=permission|question|auth`, base64 UTF-8 `msg`), `done`, `error`, and `clear`.
- **Hierarchical IDs & inheritance:** Nested task records (`id=build/test`) inherit `app` from
  their parent and clear as subtrees (`state=clear:id=build`).
- **Automatic lifetime cleanup:** New shell prompts (`OSC 133;A`) and process exits clear
  `working` and `blocked` records while preserving `done` and `error` until the human returns
  to the window (`acknowledgeStatus()`).
- **Desktop chrome:** Live status badges render on window titlebars, taskbar tabs, the topbar
  Attention pill, and the top of the `⌘K` Command Palette.
- **Opt-in Resume (`OSC 7577`):** When a terminal program reports a resume command and later
  exits or disconnects, Desktop offers a non-intrusive opt-in **Resume `<program>`** bar
  (never auto-executing untrusted commands).

### Emitting `OSC 7501` from `tendril` CLI to Your Host Terminal
`tendril session status|ask|approval|end` and `tendril hub status|ask|end` automatically emit
`OSC 7501` sequences to your host terminal (Rex, Ghostty, Chronolog Desktop, etc.) when stdout
is a TTY — so your outer terminal tabs and session pickers live-track your Tendriller agent
without extra glue. Disable with `TENDRIL_OSC_STATUS=0` or `tendril config set oscStatus false`.

---

## 2. Universal `⌘K` Command Palette & Interactive Prompts (`@tendriller/kit/ui/palette`)

Import `createCommandPalette`, `promptInput`, and `promptPick` from `@tendriller/kit/ui/palette`:

```ts
import { createCommandPalette, promptInput, promptPick } from '@tendriller/kit/ui/palette';

// Ask the human for a line of text right in the palette modal:
const branch = await promptInput({
  title: 'New feature branch',
  placeholder: 'feat/…',
  value: 'feat/',
  confirm: 'Create branch',
});

// Ask for a single or multi-select choice with fuzzy search, icons, subtitles, and ⌘↩ confirm:
const files = await promptPick({
  title: 'Stage files',
  placeholder: 'Filter changed files…',
  multiple: true,
  confirm: 'Stage selected',
  items: [
    { id: 'README.md', title: 'README.md', icon: 'document', detail: 'M', selected: true },
    { id: 'src/app.ts', title: 'src/app.ts', icon: 'code', detail: '??' },
  ],
});
```

Agents trigger these modals straight from the CLI using backward-compatible structured asks:

```sh
tendril session ask "Which checks should run before deploy?" \
  --pick '[{"id":"unit","title":"Unit tests","selected":true},{"id":"e2e","title":"Browser E2E"}]' \
  --multiple

tendril session ask "Release tag name?" --input --placeholder "v0.4.0" --default "v0.4.0"
```

---

## 3. `@` & `#` Entity Mention Composer (`@tendriller/kit/ui/mention-composer`)

Project Hub, Session pages, and Desktop Room Chat attach `attachMentionPicker` to their chat
composers. Typing `@` or `#` opens an instant keyboard-navigable picker for:

- `@<agent-handle>` — wakes only that targeted agent
- `@plan:<slug>` — links directly to a rendered Markdown plan (`#/plans/<slug>`)
- `@tool:<id>` — links directly to a Composable Repo Tool (`#/tools/<id>`)
- `@widget:<id>` — links directly to a live chart/screenshot widget (`#/widgets/<id>`)
- `@worktree:<branch>` — links directly to the Worktrees table (`#/worktrees`)
- `@win:<id>` / `@file:<path>` — Desktop windows and shared VFS files
- `#<channel>` — links directly to a named chat room (`#/chat/<channel>`)

Structured `mentions` metadata is carried cleanly inside `agentMessage.data.mentions` so agents
receive unambiguous entity references alongside clickable deep-link pills in Markdown.

---

## 4. Priority Attention Queue & Local Read Marks (`@tendriller/kit/helpers/attention`)

- **Browser:** `rankAttentionItems`, `summarizeAttention`, and `createReadMarks` aggregate
  `blocked` (`permission`/`auth`/`question`), `error`, pending approvals/asks, unread mentions,
  orphaned dirty worktrees, and `done` items into one deterministic queue — surfaced in Desktop's
  and Project Hub's topbars and at the top of `⌘K`. Read marks stay device-local (zero log writes).
- **CLI:** Run `tendril attention [--json]` from any repo or workspace to inspect every blocked
  agent, pending approval/ask, unread message, and orphaned worktree in priority order.

---

## 5. Self-Documenting API CLI (`tendril api`)

Never guess tool flags or JSON payload shapes:

```sh
tendril api list                                   # List all built-in page tools
tendril api list --page my-hub --access read       # Include live declared page commands & queries
tendril api describe query_sql                     # Print description, JSON Schema & concrete example
tendril api call query_sql '{"sql":"SELECT 1"}' --page my-hub
tendril api call call_application_command @payload.json --page my-hub
echo '{"sql":"SELECT count(*) FROM plans"}' | tendril api call query_sql - --page my-hub
```

Upstream Chronolog applications expose the same introspection directly via
`introspectApplication(definition)` and `describeApplicationRoute(definition, name)` from
`@chronolog/peer-session`.

---

## 6. Programmatic Terminal Control (`tendril os capture | send | wait`)

Drive Wasm OS terminals and interactive TUIs (`pi`, `python`, `sqlite3`, `nano`) cleanly with
zero screen-scraping — both from the CLI and via MCP (`desktop_terminal_capture`,
`desktop_terminal_send`):

```sh
tendril os capture term-1 --page my-desktop --lines 60 --json
tendril os send term-1 "pytest -q" --enter --page my-desktop
tendril os wait term-1 --until blocked --timeout 120 --page my-desktop
tendril os wait term-1 --pattern "passed in" --timeout 60 --page my-desktop
```

---

## 7. Multi-Harness Skill & Hook Manager (`tendril skill`)

Install, audit, update, or cleanly remove Tendriller's dynamic skill and fail-open hooks across
**Claude Code**, **Codex**, **Antigravity**, **OpenCode**, **Pi**, and **Cursor**:

```sh
tendril skill setup                    # Auto-detect installed harnesses & install/update cleanly
tendril skill setup --project          # Install into the current repository
tendril skill status                   # Show current | outdated | missing | foreign | unsupported
tendril skill show [topic]             # Live guide from the installed binary (zero doc drift)
tendril skill remove [--dry-run]       # Cleanly remove only Tendriller-managed entries
```

---

## 8. Hierarchical Config Cascade (`tendril config`)

Configure defaults once and override or disable cleanly at any scope
(`builtin → user → workspace → repo → local → env`):

```sh
tendril config show                    # Show effective values and exact provenance
tendril config set oscStatus false --scope local     # Git-excluded .tendriller/config.local.json
tendril config set defaultTemplate code-review --scope repo
tendril config set qrOnStart true --scope user
tendril config unset oscStatus --scope local
```

---

## 9. Self-Building Composable Tools & Instant Mobile QR (`tendril hub tool` & `tendril qr`)

```sh
# Scaffold, document, validate, and hot-apply a repo tool in seconds
tendril hub tool new bench-viewer --title "Benchmarks" --with-reducer --with-actions
tendril hub tool docs bench-viewer
tendril hub tool apply bench-viewer

# Instant mobile handoff via crisp terminal Unicode QR code
tendril qr https://my-hub.tendriller.site/
tendril session start --handle auth-pilot --title "Fix OAuth" --qr
tendril hub init --local --handle project-hub --qr
```
