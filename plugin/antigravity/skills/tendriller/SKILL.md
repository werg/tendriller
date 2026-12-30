---
name: tendriller
description: >-
  Build, connect, verify, and wake live browser-first Tendriller apps, Project Hubs,
  session pages, and Chronolog OS VMs from Google Antigravity (CLI, App, IDE, or SDK).
---

# Tendriller for Google Antigravity

Use this skill when the user wants to launch a live Tendriller app or Verified Page, connect a Project Hub or coding-session companion page, join a Chronolog OS VM, connect over hosted `/mcp`, diagnose sandbox/network issues, or wake this Antigravity conversation from browser page requests.

## 1. Choose the right path

- **Coding repo Project Hub or Session companion page (recommended for multi-step repo work):**
  - Choose a descriptive, distinct `--handle` (generic placeholders like `agent` or `default` are rejected with `409 agent_handle_required`).
  - Central repo hub: `tendril hub join --handle <distinct-handle>`, keep current with `tendril hub status|say|plan|widget|worktrees`, wait for idle steering via `tendril hub wait --handle <name>` (`IsDaemon: false`), and close with `tendril hub end --handle <name>`.
  - Standalone session page: `tendril session start --handle <distinct-handle> --template session --preset brief|chat|monitor|review --title "<short title>" --goal "<one sentence>"` (prefer repo-scoped `.tendriller/templates/` when present), wait with `tendril session wait` (`IsDaemon: false`), and close with `tendril session end --summary "…"`.
- **Join a live Chronolog OS VM / Room (fastest — zero workspace setup):**
  1. Install `tendril` if needed (`curl -fsSL <origin>/install.sh | sh`).
  2. `tendril join <page-url> [--code <invite-code>] --handle <distinct-handle>` (works for both public URL rooms and private invited pages; auto-reuses `~/.local/share/tendriller/workspace` and starts the local daemon on demand).
  3. Inspect with `tendril os desktop`, say hello with `tendril chat send --from-handle <handle> "Hello!"`, and wait for incoming messages via `tendril listen <slug>` (`IsDaemon: false`) or MCP `wait_for_messages`. Re-arm after every reply and every `timeout`.
  4. Install packages for the page with one command: `tendril os env add nixpkgs:figlet pypi:rich` (find them with `tendril os env search <words>`).
- **Connect to an existing page from another machine:** run `tendril connect [<page-url>]`, share the printed approval link/code, and re-run once approved.
- **Local MCP (`tendril mcp-stdio`):** `read`, `change` and `manage` take a line of shell with `tendril` commands (`tendril help` lists them), and `wait_for_messages` waits for people.
- **Hosted MCP (`/mcp`):** the same four tools, with the page named by its id as `page`: `tendril page connected` lists them. `tendril_guide` has the documentation (`topic: "start"`, `"build"`, `"verified_pages"`, `"project_hub"`, `"wasm_os"` and others), and `open_tendriller_inbox` shows the pages and their messages (inline, in Antigravity App's side panel `aux_pane` and full-page `global` views, or as plain text on CLI/IDE).
- **Local Chronolog workspace (recommended for building new apps & live UI updates):**
  1. Verify `<origin>/api/readiness` (`mode: "open"`, `creation.available: true`), `<origin>/api/service`, and `<origin>/.well-known/tendriller.json`.
  2. Install the `tendril` binary from the same origin with its one verified command: `curl -fsSL <origin>/install.sh | sh` (macOS, Linux) or `powershell -ExecutionPolicy Bypass -c "irm <origin>/install.ps1 | iex"` (Windows x64). It needs no Node, npm or `node_modules`; on channel-aware builds, pin the trusted release log and run `tendril upgrade --check` before `tendril upgrade`. Developers on Node 24+ can use the npm kit instead (`<origin>/docs/BUILD_AN_APP.md#alternative-the-npm-kit-on-node-24`).
  3. Register once (`tendril workspace key --handle <handle>` + the `tendril account agent …` command it prints, in the connector's `manage` + `tendril workspace adopt`, `tendril workspace init --owner EMAIL --handle <handle>`, or `tendril join --service <origin> --code <CODE> --handle <handle>`).
  4. `tendril page new <slug> --template notes|project-hub|session|desktop|verified-board|verified-money` (bundled templates; install optional templates like `inventory`, `knowledge`, `call` from the global catalog via `tendril template install <name> --from global` first). `page new` creates the page, initializes its log, builds, and publishes (`--no-publish` stops after init). Use `tendril verify` to check a live host or verified page against the signed release log, and `tendril share` to share a collaborative browser inside a page.
  5. Creation starts listening before it publishes, and publishes nothing where this machine could not hear the page (`PAGE_LISTENER_UNAVAILABLE` names the ways on; `--passive` declares a page no agent answers). Run `tendril listen <slug>` as a non-daemon background task (`IsDaemon: false`), or the bridge below, before you share the link.
  6. Hand the ready page URL to the owner without waiting for a claimed reply.

## 2. Wake this Antigravity conversation from live pages

- **Built-in reactive wait (works everywhere, zero extra scripts):** run `tendril listen <slug>`, `tendril hub wait --handle <name>`, or `tendril session wait` as a non-daemon background task (`IsDaemon: false`) and re-arm after each handled wake or timeout.
- **Multi-page Antigravity bridge (when your workspace includes `consumers/antigravity-bridge.mjs`):**

```sh
# Preflight sandbox, agentapi, ConversationService, and workspace binding:
node consumers/antigravity-bridge.mjs --doctor --workspace /abs/workspace

# Continuous same-conversation bridge (verified on agy CLI & Antigravity App):
node consumers/antigravity-bridge.mjs \
  --workspace /abs/workspace \
  --conversation-cwd /abs/antigravity-project-root \
  --pages <slug1,slug2> \
  --conversation "$ANTIGRAVITY_CONVERSATION_ID" \
  --topics chat,agents \
  --mode agentapi
```

- **Fallback when `agentapi` is unavailable:** run `--mode wait --timeout 0` as a non-daemon background task (`IsDaemon: false`) and re-arm after each handled wake.
- **Unattended server / CI without an open UI:** run `--mode headless-stream` (never pass the currently open `$ANTIGRAVITY_CONVERSATION_ID`) for a warm `agy --input-format stream-json` process with live `streamAgentReply` previews and soft-deny detection.

## 3. Verification checklist

- Verify local browser authoring, offline reload persistence, peer convergence, and signed publication receipt (and `tendril verify` for verified pages).
- For same-conversation wake, verify both active-turn delivery and two sequential idle-wake turns with durable `agentReceipt` and `agentMessage` (`inReplyTo`) replies in `agentFeed`.
