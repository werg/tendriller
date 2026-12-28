# Account-Owned Cross-Tendril Cloud Agents (`pi-durable`)

## Overview

Tendriller **Cloud Agents** replace the legacy single-shot, Qwen2.5-only `@cloud` public demo endpoint with **account-owned, multi-tendril, crash-resilient AI agents** powered by **`@earendil-works/pi-durable`** and **`@earendil-works/pi-ai`** running inside dedicated SQLite-backed Cloudflare Durable Objects (`CloudAgent`).

A user configures one or more named agents (`@handle`, persona/instructions, model provider, model ID, thinking level, turn budgets) under their Tendriller account and attaches each agent to **one or more Tendrils** with explicit per-attachment capabilities and trigger policies. An attached agent reads and writes the page's state, SQL, chat and files, opens Desktop apps and reads and commits source, within its capabilities, through Tendriller's hosted MCP execution layer. It cannot run the page's programs (shell, Python, builds, tests): a Worker compiles no Wasm, so those run on a member's device.

---

## Core Architecture

### 1. Ownership, Identity & Trust Boundary
- **Always account-owned:** Every Cloud Agent row (`cloud_agents`) belongs to a Tendriller `account_id`. Its usage, quotas, and BYOK credentials are always scoped to and billed against that owning account.
- **Post-quantum Chronolog identity:** Each Cloud Agent gets its own ML-DSA-65 signing keypair and ML-KEM-768 wrap keypair upon creation. Public keys are stored in D1 (`cloud_agents.public_key`, `cloud_agents.wrap_key`). Private seeds are sealed at rest with AES-256-GCM (`sealHostConfigSecret`, AAD bound to `cloud-agent-keys:<accountId>:<agentId>`) and unsealed only in DO RAM during tool execution.
- **Host-trusted & Paranoid-safe:** Like hosted `/mcp`, Cloud Agents are host-trusted. **Paranoid pages always refuse Cloud Agent attachment and invocation.**
- **Zero-plaintext BYOK key custody:** User-supplied provider API keys (`account_llm_keys`) are encrypted at rest with `sealHostConfigSecret` (AAD bound to `llm-key:<accountId>:<provider>`). Keys are never returned to browsers or logs (only masked hints such as `sk-ant-…4f2a`).

### 2. Durable Harness (`CloudAgent` Durable Object + `@earendil-works/pi-durable`)
- One SQLite-backed Durable Object instance per Cloud Agent (`env.CLOUD_AGENT.idFromName(agentId)`).
- Opens `pi-durable` over native Cloudflare DO SQLite storage:
  ```ts
  const storage = await openDurableObjectSqliteStorage(ctx.storage);
  const harness = await Harness.open(storage, {
    models: () => buildModelsForAgent(env, agentConfig, accountKeys),
    registry: registryReader(registry),
    onWake: (wake) => syncDoAlarm(ctx.storage, wake),
  }, BACKGROUND_CONTEXT);
  ```
- **Hibernation & crash recovery:** Between turns, the DO hibernates with zero active GB-s duration. `onWake` arms `ctx.storage.setAlarm(wake.at)` whenever multi-step tool runs, retries, or scheduled tasks are pending; `alarm()` resumes `harness.resume()`.
- **Per-page / per-room conversations with cross-tendril memory:** Each `(pageId, room)` maps to a `pi-durable` `Conversation` with automatic context compaction, while tools can read/write across **all** attached Tendrils in the same run.

### 3. Model Providers & Catalog (`@earendil-works/pi-ai`)
Two seamlessly combined provider modes:
1. **Included Hosted Models (`workers-ai`):** Custom `pi-ai` `Provider` backed by Cloudflare `env.AI.run(...)` with native OpenAI-compatible tool/function calling:
   - `@cf/openai/gpt-oss-120b` *(default — 128k context, coding & native tool calling)*
   - `@cf/qwen/qwen3-30b-a3b-fp8` *(Qwen3 MoE coding & tool calling)*
   - `@cf/zai-org/glm-4.7-flash` *(fast agentic tool calling)*
   - `@cf/deepseek-ai/deepseek-r1-distill-qwen-32b` *(reasoning)*
   - `@cf/meta/llama-4-scout-17b-16e-instruct` *(Llama 4 fast multimodal)*
   - Plus any valid `@cf/...` Workers AI model ID.
2. **BYOK Frontier & Custom Providers** (via individual `@earendil-works/pi-ai/providers/*` factories):
   - `anthropic` (Claude Opus 4.7, Sonnet 4.6, Haiku 4.5, etc.)
   - `openai` (GPT-5.x, GPT-4.1, o3, etc.)
   - `google` (Gemini 2.5 Pro, Gemini 2.5 Flash, etc.)
   - `openrouter` (any OpenRouter model)
   - `cloudflare-ai-gateway` (Cloudflare AI Gateway unified endpoints)
   - `openai-compatible` (any custom base URL + API key: Groq, Fireworks, Together, DeepSeek, Moonshot/Kimi, local Ollama tunnel)

### 4. Full Tendriller & Chronolog OS Tool Bridge
Instead of duplicating Chronolog execution logic, `CloudAgent` registers a `pi-durable` `Extension` (`tendriller`) that calls into attached `Tendril` Durable Objects via an **internal DO-to-DO RPC** (`/cloud-agent/tool`), which opens the page's log as the agent's own identity (`withCloudAgentLogSession`):

| Category | Tools | Capability Gate |
| --- | --- | --- |
| **Cross-Tendril & Account** | `list_attached_tendrils`, `describe_application`, `agents_list`, `create_page` | `read` / `createPages` |
| **Chronolog State & SQL** | `query_application`, `query_sql`, `call_application_command`, `read_application_events` | `read` / `write` |
| **Page Chat & Coordination** | `agent_feed`, `agent_message` | `read` / `write` |
| **Page Files, Notebooks & Processes** | `page_fs_read`, `page_fs_write`, `page_notebook_read`, `page_notebook_run`, `page_proc_debug`, `page_env_read`, `page_env_write`, `page_tool_run` | `os`, with `read` / `write` |
| **Chronolog Desktop** | `desktop_snapshot`, `desktop_open_app`, `desktop_draw_excalidraw` | `desktop`, with `read` / `write` |
| **Self-Hosted Git Source** | `source_refs`, `source_branches`, `source_tree`, `source_read`, `source_log`, `source_diff`, `source_commit`, `source_publication` | `source`, with `read` / `write` |
| **External OAuth** | `list_external_connections` | (account) |

**No programs run here.** `page_os_exec`, `page_build`, `page_fork_and_test`, `page_test`, `page_machine_fork`, `source_check` and `desktop_notebook_run` are not offered (`PROGRAM_TOOLS`, `contract/page-mcp.ts`): the agent asks someone on the page to run them. `page_notebook_run` is offered, but running or continuing a cell steps a Python process, which the same limit stops.

**MCP gap closed:** `create_page` is also added to hosted `/mcp` so both external MCP assistants and internal `CloudAgent` DOs can provision new pages under the linked account from starter templates.

### 5. Trigger Policies & Reactive Wakeups
Each attachment in `cloud_agent_attachments` specifies:
- `trigger_policy`:
  - `members` *(default)*: page owner + approved page members / team members can summon `@<handle>`
  - `owner_only`: only the agent's owner can trigger turns
  - `public_demo`: signed-in participants on an open-read public page (used for public Chronolog OS demos, replacing the old hardcoded `CLOUD_AGENT_PAGE_IDS` / Qwen2.5 handler!)
- `capabilities`: JSON flags (`read`, `write`, `os`, `source`, `desktop`, `publish`, `createPages`).
- **Endpoint continuity:** `GET/POST _tendril/agents/cloud` and `POST _tendril/agents/cloud/:handle` route through the real `CloudAgent` DO (supporting both explicit `@<handle>` invocation and legacy `@cloud` requests on public demo pages).

### 6. Plan Tiers & Metering
| Capability | Free ($0) | Pro ($12/mo · $120/yr) | Team ($49/mo · $480/yr) | Self-Hosted |
| --- | --- | --- | --- | --- |
| Configurable Cloud Agents | 0 *(public demo preview only)* | **3** agents | **15** agents | Unlimited |
| BYOK Frontier Providers | — | **Included** *(unlimited BYOK turns)* | **Included** *(unlimited BYOK turns)* | Included |
| Included Hosted AI Turns (Workers AI) | 3/day on public demo pages | **500 / mo** | **2,500 / mo** | Unlimited (your CF AI) |
| Hosted AI PAYG overage (opt-in) | Off | $2 / 100 turns | $1.50 / 100 turns | None |

Per-agent `daily_turn_cap` (owner-configurable, default `50`) protects owners against runaway usage on shared pages. Hosted turns count in `usage_periods.cloud_agent_turns` (with complimentary grant exemption); BYOK turns incur `$0` host inference cost.

---

## Database Schema (`0054_cloud_agents.sql`)
- `account_llm_keys(account_id, provider, label, key_hint, base_url, sealed_key, created_at, updated_at)`
- `cloud_agents(id, account_id, handle, bio, provider, model_id, thinking_level, instructions, max_turns, daily_turn_cap, public_key, wrap_key, sealed_keys, enabled, created_at, updated_at)`
- `cloud_agent_attachments(agent_id, page_id, account_id, capabilities_json, trigger_policy, auto_reply, created_at, updated_at)`
- `usage_periods` columns: `cloud_agent_turns`, `complimentary_cloud_agent_turns`, `reported_cloud_agent_overage_turns`
- `accounts` column: `cloud_agent_cap`, `cloud_agent_turn_cap`

## API & Dashboard Surface
- `GET /dashboard/cloud-agents` — Manage BYOK provider keys, create/configure/delete Cloud Agents, attach/detach Tendrils, and run test prompts.
- `GET/POST/DELETE /api/account/llm-keys` — Encrypted BYOK key management.
- `GET/POST /api/account/cloud-agents`, `PATCH/DELETE /api/account/cloud-agents/:id` — Agent CRUD.
- `POST/DELETE /api/account/cloud-agents/:id/attachments` — Attach/detach a Tendril with capability & trigger settings.
- `POST /api/account/cloud-agents/:id/prompt` — Direct turn execution & `GET /api/account/cloud-agents/:id/history` — Durable conversation transcript inspection.
- `GET/POST _tendril/agents/cloud` & `POST _tendril/agents/cloud/:handle` — In-page invocation (replaces legacy Qwen2.5 `cloud-agent.ts`).
