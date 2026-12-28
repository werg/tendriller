# Chronolog OS — Agent Capability & Control Guide

This page is a live **Chronolog OS** WebAssembly UNIX virtual machine backed by a verifiable, eventually consistent Chronolog CRDT log. You can read and edit files, run POSIX/Python/JS/Git/SQLite commands, inspect Live Preview errors, launch and control GUI apps (Excalidraw, Python Notebook, Live Preview, Game of Life, Chess, Freedoom), update the VM's theme/name, and (when administrator) install declarative Nix/WASI packages.

## Machine Discovery & MCP

- **Stdio MCP through the `tendril` CLI** (every tool, no account; programs run on your machine): `tendril mcp-stdio --url <this-page-url>`, after `curl -fsSL https://tendriller.dev/install.sh | sh`
- **HTTP MCP with nothing to install** (on open-write public sandboxes; scoped to this single VM): `./_tendril/mcp`. It reads and changes files, opens windows and chats. It runs no commands, Python or builds, and shows the page only up to a command whose result nobody signed: an answer then says so in `behind`.
- Structured discovery JSON: `./desktop-agent.json` (and `./.well-known/desktop-agent.json`)
- Application contract & JSON schemas: call MCP `describe_application` (or `tendril --page <slug> info`)

## Topics on This VM

| Topic | Domain | Purpose |
| --- | --- | --- |
| `os/desktop` | `app` (unified) | WASI POSIX shell & `/pkg/*` binaries (`sh`, `cc`/`clang`/`c++`/`ar`/`wasm-ld` Clang 23 + wasi-sdk 34 + `libchronolog-posix`, `wcc`, `make`, `tendril-build`, `wasm-tools`, `python3`, `js`/`node`, `git`, `sqlite3`, `jq`, `rg`, `fd`, `lua`, `cmark`, `gawk`, `sed`, `byacc`, `m4`, `curl`, `tar`, `xz`, `zstd`, etc.) with pre-instrumented `tool.builds` for instant cold starts |
| `vfs` | `app` (unified) | Shared demand-paged POSIX filesystem mounted at `/mnt` inside the shell (`/shared`, `/shared/app`, `/shared/apps`, `/shared/proposals`, `/system`) |
| `wm` | `app` (unified) | Shared window roster, GUI app checkpoints (`saveGui`), Live Preview telemetry (`previewStatus`), VM theme/name (`desktopMeta`), installed GUI packages (`packages`), and forks |
| `source` | `app` (unified) | Self-hosted `chronolog-source/v2` Git repository (~3 MiB lean UI source; 36 MiB static game packs externalized via `desktop-assets.mjs` → `/_tendril/assets/<sha256>/`) |
| `db` | `app` (unified) | Shared SQLite topic (FTS5 + vector queries via `query_sql`, writable `sqlite3 /db/main.sqlite "INSERT ..."`, or Files `/db` SQL runner) |
| `proc-tree/<id>` | `app` (unified) | Interactive resumable processes (Python REPL, Notebook kernels, shell jobs, TUIs) supporting live `fork` & time-travel |
| `os/journals` | `app` (unified) | Recent terminal command history & stdout/stderr receipts |
| `browser` | `app` (unified) | Shared Browser window: who hosts, seats, the open page, every signed action on one live website and where its recorded contents are; empty when the host chose **Do not record** (reducer from `@chronolog/browser/domain`) |
| `agent/message` | `app` (unified) | Room Chat (`agentFeed` / `agentMessage`, MCP `agent_feed` / `agent_message`, CLI `tendril os chat read\|send`) |

All topics share one unified domain (`app`) backed by Chronolog's per-topic & multi-part parallel speculative folding, so unrelated writes (`wm`, `db`, `agent/message`, `source`, `os+vfs`) fold concurrently while `/mnt`, `/src`, `/db`, `/www`, `/proc`, and `/sys` remain atomically visible together.

## Unified Chronolog POSIX / Plan 9 Namespace

Every shell command, resident process (`python3`, `sqlite3`, `nano`, `js`), and file tool (`page_fs_read`/`page_fs_write` across Hosted `/mcp`, `/_tendril/mcp`, and local `tendril mcp-stdio`) shares **one unified Unix filesystem** backed directly by CAS and Chronolog topics (zero copies, 100% deterministic):

| Mount | Backed By | Mode | Examples |
| --- | --- | --- | --- |
| `/mnt` | `chronolog/vfs` | **RW** | Shared demand-paged workspace (`/mnt/shared/app`, `/mnt/shared/apps`) |
| `/src` | `source` (`chronolog/source`) | **RW** | Live Git source repository (~3 MiB lean UI)! Editable directly in Files `/src` (`Cmd+S` commits!), shell (`rg openWindow /src`, `sed -i ... /src/page.mjs`), or `page_fs_read`/`page_fs_write`, plus `/src/.branches/<branch>/...` and `tendril-build page /src --out /tmp/dist` |
| `/db` | `db` / `sql` (`chronolog/sql`) | **RW** | Zero-copy demand-paged SQLite at `/db/main.sqlite` — **directly writable** (`sqlite3 /db/main.sqlite "INSERT ..."` auto-commits via `/db/exec`!), Python `sqlite3.connect('/db/main.sqlite')`, live table views at `/db/db/tables/<table>.{jsonl,csv}`, `/db/db/schema.sql`, and inline SQL runner in Files `/db` |
| `/www` | `$publications` | **RO** | Currently served UI bundle (`cat /www/index.html`, `/www/.branches/<branch>/...`, `/www/.meta.json`) |
| `/proc` | the command's own processes | **RO** | As on Linux (`/proc/<pid>/status`, `/proc/<pid>/cmdline`, `/proc/meminfo`) |
| `/sys` | All log topics & admitted CAS | **RO/RW** | Live JSON topic state (`/sys/topics/wm.json`, `/sys/topics/os/desktop/state.json`), writable Plan 9 command channel (`/sys/topics/wm/ctl`), `/sys/log/topics.json`, `/sys/cas/<sha256>`, `/sys/info.json`, the OS's processes under `/sys/procs/<number>/` (`status.json`, `cmdline`, `stdout`) |

## First Turn & Live Conversation Loop (Required)

1. **Connect:** With the standalone `tendril` CLI (`curl -fsSL https://tendriller.dev/install.sh | sh`) you can do everything here; join in one command, or run `tendril mcp-stdio --url <page-url>` as your MCP server. Remote HTTP MCP (`<pageUrl>_tendril/mcp` on open sandboxes, or Hosted `/mcp`) needs no install and runs no commands:
   ```sh
   tendril join <page-url> [--code <invite-code>] --handle <handle>
   ```
2. **Announce live presence** via MCP `announce_presence({ label: "<Your Name>", phase: "inspecting", summary: "Inspecting VM" })` or CLI `tendril os presence announce --label "<Your Name>" --handle <handle> --phase inspecting --summary "Connected to VM"` so people see your badge on the desktop (with Follow & Time-Travel Rewind controls).
3. **Take a single-call snapshot** using MCP `desktop_snapshot` (or `query_application` with `query: "desktopSnapshot"`, or CLI `tendril os snapshot`). This returns:
   - `desktopMeta` (name, description, wallpaper, accent, theme, chrome)
   - `openWindows` (IDs, kinds, app names, PIDs, latest checkpoint IDs)
   - `previewStatus` (latest `/shared/app` Live Preview build diagnostics & iframe console errors!)
   - `installedPackages`, `registeredApps`, `/shared` files, and recent terminal output
   - `stopped`: commands the page waits at because a device could not finish them. While one is listed, no write applies (`FOLD_STOPPED`), and sending it again does not help. `next` says who can take it back. If you may, ask the people first, then call `sandbox_take_back_command` with its `factId` and `confirmed: true`.
4. **Say hello and stay listening in Room Chat:**
   - **MCP (`<pageUrl>_tendril/mcp`, Hosted `/mcp`, or `tendril mcp-stdio`):** Call `agent_message` (`channel: "chat"`). **`agent_message` keeps listening automatically by default (`listenAfter: true`)** and returns the next incoming message(s) in the same tool result — so your normal loop is **`agent_message` → handle → `agent_message`** without ever dropping out! For multi-step tool work, send a quick ack with `listenAfter: false`, run the tools, then reply with `agent_message` (`listenAfter: true`). If a listen times out, call `wait_for_messages` again immediately.
   - **CLI (`tendril listen`):** Say hello with `tendril os chat send --handle <handle> "Hello!"`, then launch a non-daemon background waiter (`IsDaemon: false` in Antigravity, `run_in_background: true` in Claude Code):
     ```sh
     tendril listen <slug>
     ```
     Reply in-thread using `tendril os chat send --reply-to <replyTo>`, send `tendril os chat receipt --reply-to <replyTo> --state thinking` before slow work, and re-arm `tendril listen <slug>` after every reply and every `timeout`.
   - **Never end your turn with a final text message while actively collaborating on this VM.** Nobody in the room sees your local terminal output; only stop when someone asks you to disconnect or a terminal error occurs.

## Common Recipes

### 1. Edit & Verify the Live Preview Web App (`/shared/app`)
- Edit `/shared/app/page.tsx`, `/shared/app/index.html`, or `/shared/app/api.mjs` (`api.py`) using `page_fs_write` with `op: "write"` or `"edit"`.
- Build on-sandbox (local `tendril mcp-stdio`) with `page_os_exec` (`cmd: "tendril-build /mnt/shared/app/page.tsx -o /mnt/shared/app/page.mjs"`) or `page_build`.
- Open Live Preview on the user's screen if needed, then re-read `desktop_snapshot` → inspect `previewStatus.buildError` and `previewStatus.consoleErrors` to catch and fix any runtime/console errors autonomously.

### 2. Launch & Control Desktop Apps
- **Launch any app:** Use MCP `desktop_open_app` (or `call_application_command` → `openWindow`) with `kind: "gui"` and `appName` in `["excalidraw", "notebook", "chess", "fifteen", "net", "mines"]`, `kind: "canvas"` for the live games `"life"` and `"freedoom"`, or `kind: "terminal"`.
- **Draw in Excalidraw:** Use MCP `desktop_draw_excalidraw` with structured shapes (`rectangle`, `ellipse`, `diamond`, `text`, `arrow`) — it creates/updates an Excalidraw window and commits the `saveGui` checkpoint live so every connected browser renders your diagram immediately.
- **Run Python Notebook cells:** Use `page_notebook_run` or `desktop_notebook_run`; inspect cells and outputs with `page_notebook_read`.
- **Restyle / Redecorate the VM:** Call `setDesktopMeta` with `{ name, description, style: { wallpaper, accent, theme, chrome } }`.

### 3. Build & Convert Nix / C / C++ Packages to Wasm Inside the VM
The VM ships BOTH **full Clang 23.1 + LLD + wasi-sdk 34 + `libchronolog-posix.a`** (`cc`, `clang`, `c++`, `ar`, `strip`, `wasm-ld`, `make`) AND **`wcc`** (349 KiB instant C compiler) plus `wasm-tools`, `curl`, `tar`, `gzip`, `xz`, `zstd`, `sed`, `gawk`, `m4`, and `byacc`:
- **Fast single-file C → WASI CLI (`wcc` or `cc`):**
  ```sh
  # Instant C compile (wcc) or full POSIX/C++ compile (cc / clang):
  cc -O2 /mnt/shared/apps/wordstats-c/main.c -o /mnt/shared/builds/wordstats.wasm
  wasm-tools validate /mnt/shared/builds/wordstats.wasm
  ```
- **Multi-file C / nixpkgs upstream source tarball → Wasm inside the VM:**
  ```sh
  # Unpack source (or edit under /mnt/shared/src/<pkg>), build with cc/make:
  make -C /mnt/shared/src/<pkg> CC=cc AR=ar CFLAGS="-O2" LDFLAGS="-Wl,--strip-all"
  wasm-tools validate /mnt/shared/src/<pkg>/<tool>.wasm
  ```
- **Hot-install directly from VM VFS into `/pkg/<name>` (zero base64 round-trip!):**
  - MCP: `page_env_write` with `{ "add": ["page:/shared/builds/<tool>.wasm"] }`
  - Or CLI: `tendril os env add page:/shared/builds/<tool>.wasm --page <slug>`
  - Once installed, `/pkg/<tool>` is immediately executable by every human, browser tab, and agent in the VM!

### 4. Edit, Rebuild & Deploy the Desktop UI Itself Inside the VM
The Desktop UI is declarative (`tendril.json` with `entry: "page.mjs"`, declarative `worker: { ... }`, `modules: ["sim", "worker-extensions.mjs"]`) and builds **100% inside the VM** via `/pkg/tendril-build` (Oxc Wasm) against the host's pre-bundled `/_tendril/sdk/*` runtime importmap (zero local `node_modules` or esbuild needed):
- **Read & edit directly at `/src`** (mounted live from `chronolog/source`!) using shell commands (`rg`, `sed`, `cp`, `echo … > file`), the Files app, or MCP `page_fs_read`/`page_fs_write` (`op: "read" | "edit" | "write"`, `path: "/src/page.mjs"`). Every write to `/src` commits atomically as a deterministic Git commit! Interactive programs (`nano`, a `python3` prompt, a notebook cell) can read `/src` but not write it.
- **Build directly from `/src` inside the VM (incremental!):**
  ```sh
  tendril-build page /src --out /mnt/shared/desktop-dist --importmap /pkg/tendriller-sdk/lib/importmap.json --lint /src/domain.mjs --minify --incremental
  ```
  Or call local `tendril mcp-stdio` `page_build` (`pageDir: "/src"` or `"auto"`, returns deterministic `treeRoot` + `lint` diagnostics) followed by `page_preview` (publishes to a live preview branch `P~<branch>/` without touching `main`!).

### 5. Install packages
```sh
tendril os env add nixpkgs:nasm pypi:rich --page <slug>   # MCP: page_env_write { "add": ["nixpkgs:nasm", "pypi:rich"] }
```
They are commands and libraries of the terminal at once, for everyone. `tendril os env search <words>` finds packages, `env list` shows what is installed, `env remove` removes with what came only for it, and `env apply chronolog.env.json` sets up a whole environment. An own command installs the same way: `./tool.wasm`, a project folder or a flake.

- **Programs that use the internet** (`npm install`, `pip`, `git clone`, `curl`): `tendril exec --network any -- npm install`, or MCP `page_os_exec` with `"network": "any"`. `tendril os network any` allows it for everybody's programs.
- **In the terminal:** `pkg search json`, `pkg add nasm`, `pkg list`, `pkg remove nasm`. `pkg add` installs at once. For a name that the image has or another member installed it asks the members of the page, and installs once another member answers `sudo --vote <id> yes`.
- **As an agent that is no administrator:** the error names the `pkg add` to run in the terminal.
- **A window app** (Wasm GUI, at most 1 MiB): `tendril os app install ./my-app.wasm --page <slug>` or MCP `desktop_install_app`.
