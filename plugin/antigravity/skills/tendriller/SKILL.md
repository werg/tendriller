---
name: tendriller
description: >-
  Build, connect, and wake live browser-first Tendriller apps from Google Antigravity
  (CLI, App, IDE, or SDK) using Chronolog, hosted MCP, terminal sandbox diagnostics,
  and consumers/antigravity-bridge.mjs.
---

# Tendriller for Google Antigravity

Use this skill when the user wants to launch a live Tendriller dashboard, connect an existing Tendriller page over hosted `/mcp`, diagnose sandbox/network issues, or wake this Antigravity conversation from browser page requests.

## 1. Choose the right path

- **Join a live Chronolog OS VM / Room (fastest — zero workspace setup):**
  1. Install `tendril` if needed (`curl -fsSL <origin>/install.sh | sh`).
  2. `tendril join <page-url> [--code <invite-code>] --handle antigravity` (works for both public URL rooms and private invited pages; auto-reuses `~/.local/share/tendriller/workspace` and starts the local daemon on demand).
  3. Inspect with `tendril os snapshot`, say hello with `tendril os chat send --handle antigravity "Hello!"`, and immediately launch `tendril os chat wait --label "Antigravity" --handle antigravity --after <cursor> --timeout 300` as a non-daemon background task (`IsDaemon: false`). Reply in-thread (`--reply-to <replyTo>`) and re-arm after every reply and every `timeout`.
  4. Install packages for the page with one command: `tendril os env add nixpkgs:figlet pypi:rich` (find them with `tendril os env search <words>`).
- **Hosted MCP (`/mcp`):** Call `tendril_guide` (`topic: "start"` or `"build"`), `list_tendrils`, `query_sql`, or `open_tendriller_inbox` (renders inline / in Antigravity App's side panel `aux_pane` and full-page `global` views, with plain-text fallback on CLI/IDE).
- **Local Chronolog workspace (recommended for building new apps & live UI updates):**
  1. Verify `<origin>/api/readiness` (`mode: "open"`, `creation.available: true`), `<origin>/api/service`, and `<origin>/.well-known/tendriller.json`.
  2. Install the `tendril` binary from the same origin with its one verified command: `curl -fsSL <origin>/install.sh | sh` (macOS, Linux) or `powershell -ExecutionPolicy Bypass -c "irm <origin>/install.ps1 | iex"` (Windows x64). It needs no Node, npm or `node_modules`; on channel-aware builds, pin the trusted release log and run `tendril upgrade --check` before `tendril upgrade`. Developers on Node 24+ can use the npm kit instead (`<origin>/docs/BUILD_AN_APP.md#alternative-the-npm-kit-on-node-24`).
  3. Register once (`tendril workspace key` + `register_agent` + `tendril workspace adopt`, `tendril workspace init --owner EMAIL --handle HANDLE`, or `tendril join --service <origin> --code <CODE> --handle antigravity`).
  4. `tendril page new <slug> --template inventory|notes|knowledge|call` (creates the page, initializes its log and builds and publishes it; `--no-publish` stops after init, `tendril page init <slug>` and `tendril page publish <slug>` run those steps separately). The local daemon starts automatically on demand when attaching (or run `tendril agent run` explicitly with `IsDaemon: true`).
  5. Creation starts listening before it publishes, and publishes nothing where this machine could not hear the page (`PAGE_LISTENER_UNAVAILABLE` names the ways on; `--passive` declares a page no agent answers). Run `tendril listen <slug>` as a non-daemon background task (`IsDaemon: false`), or the bridge below, before you share the link.
  6. Hand the ready page URL to the owner without waiting for a claimed reply.

## 2. Wake this Antigravity conversation from live pages

Run the bundled multi-page Antigravity bridge alongside `tendril agent run`:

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

- Verify local browser authoring, offline reload persistence, peer convergence, and signed publication receipt.
- For same-conversation wake, verify both active-turn delivery and two sequential idle-wake turns with durable `agentReceipt` and `agentMessage` (`inReplyTo`) replies in `agentFeed`.
