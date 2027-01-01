# AI Compute, Cloud Agents & BYOK

Tendriller gives applications and coding agents **three complementary AI layers** so you can pick the right trust, offline, and billing boundary for every workflow:

| Layer | Surface | State & Tools | Offline / Cost |
| --- | --- | --- | --- |
| **1. Local Peer Inference** | `@tendriller/kit/media/inference-client` + `servePeerInference` | Stateless P2P to your own machine | Free forever on all plans; works offline/LAN; requires your native peer online |
| **2. Stateless Page AI Compute** | `@tendriller/kit/helpers/ai` (`createPageAi()`) → `/_tendril/ai/*` | Harness-independent `chat`, `chatStream` (SSE), `json`, `decide`, `embed`, `transcribe` | Opt-in per tendril (Pro/Team/Self-Hosted); Workers AI units or **0-unit BYOK**; always off on Paranoid pages |
| **3. Durable Cloud Agents** | `CloudAgent` DO (`@earendil-works/pi-durable`) → `/_tendril/agents/cloud/:handle` | Multi-turn persistent memory + full Chronolog OS, SQL, Git source, Desktop, Chat, `create_page` tools across attached tendrils | Account-owned (Pro: 3, Team: 15, Self-Hosted: unlimited); Workers AI units or **0-unit BYOK**; always off on Paranoid pages |

Manage BYOK keys, Cloud Agents, and per-tendril Page AI Compute together at **`/dashboard/cloud-agents`**.

---

## 1. Stateless Page AI Compute (`/_tendril/ai/*`)

Enable Page AI Compute on any owned non-Paranoid tendril via:
- **Dashboard:** `/dashboard/cloud-agents` → **Page AI Compute API**
- **Account REST API:** `PUT /api/account/page-ai/:pageId`
- **Coding agents (one-click owner approval):** run `tendril account action page.ai.configure '{…}'` to generate a single-click `reviewUrl` for the owner.

### Browser usage with `@tendriller/kit/helpers/ai`

Always check `await ai.status()` first so your page degrades gracefully offline, on Free accounts, or in Paranoid mode (ordinary Chronolog reads/writes must never depend on AI availability).

```js
import { createPageAi } from '@tendriller/kit/helpers/ai';

const ai = createPageAi();
const cap = await ai.status();

if (cap.available) {
  // 1. Live streaming chat (SSE)
  let draft = '';
  const final = await ai.chatStream(
    { system: 'Be concise.', prompt: 'Summarize these meeting notes.' },
    (ev) => {
      if (ev.type === 'delta') {
        draft += ev.delta;
        renderDraft(draft);
      }
    },
  );

  // 2. Strict JSON extraction
  const { json } = await ai.json({
    prompt: 'Extract merchant, total, and currency from: "Blue Bottle Coffee $6.50"',
    schema: {
      type: 'object',
      properties: {
        merchant: { type: 'string' },
        total: { type: 'number' },
        currency: { type: 'string' },
      },
      required: ['merchant', 'total', 'currency'],
    },
  });

  // 3. Decision / classification models (choice, bool, score)
  const { answers } = await ai.decide({
    input: ticketText,
    questions: {
      severity: { type: 'choice', instructions: 'Triage severity', options: ['low', 'medium', 'urgent'] },
      needsEscalation: { type: 'bool', instructions: 'Page on-call immediately?' },
      clarity: { type: 'score', instructions: 'Report clarity 0–10', min: 0, max: 10 },
    },
  });

  // 4. Dense vector embeddings for `chronolog-db` `sqlite-vec` hybrid search
  const { embeddings } = await ai.embed(['local-first sync', 'post-quantum cryptography']);

  // 5. Audio speech-to-text transcription
  const { text, language } = await ai.transcribe(recordedAudioBlob, { language: 'en' });
}
```

### Security & Guardrails
- **Off by default** on every page; **always refused (`403 paranoid_mode`) on Paranoid pages**.
- **Caller policy per tendril:** `owner_only` (default), `members` (owner + admitted members), or `visitors` (public pages).
- **Atomic daily circuit breaker (`dailyUnitCap`):** defaults to `50` units/day per page so a runaway UI loop or shared visitor cannot exhaust your monthly allowance.
- **What is charged:** a call is refused before it starts where the page's or the month's units don't cover its largest answer. Once a model ran, its units are charged, also where the caller left or the answer was not usable.
- **Choosing a provider per call:** `provider` and `model` in a request are taken only where the page's `allowModelOverride` is on.
- **Changing the settings:** `page.ai.configure` changes the fields it names and keeps the others.
- **Reviewed input pattern:** Follow [AI_INPUT.md](AI_INPUT.md) — treat model outputs as editable suggestions and let the user or an explicit command commit reviewed state into Chronolog.

---

## 2. Durable Cross-Tendril Cloud Agents (`pi-durable`)

Each Cloud Agent is owned by your account, has its own **ML-DSA-65 + ML-KEM-768** Chronolog identity, runs in its own SQLite-backed `CloudAgent` Durable Object (`@earendil-works/pi-durable`), and can be attached to **one or more tendrils** with per-tendril capabilities (`read`, `write`, `os`, `source`, `desktop`, `publish`, `createPages`) and trigger policies (`members`, `owner_only`, `public_demo`).

### Who asks decides what it may do
The agent acts with your rights only when you ask it, from your account or from a page.

- **You** reach every tendril it is attached to, `createPages` and your connections.
- **A member or visitor** reaches the page they ask from, and no other. The agent writes or publishes for them only where its attachment and their own role on the page both allow it, and it creates no pages.
- Their conversations are kept apart from yours. Read them with `GET /api/account/cloud-agents/:id/history?visitors=1`.
- A turn whose asker leaves, or that runs out of time, is stopped and charged for what it used.

### Endpoints
- **Account REST API:**
  - `GET/POST /api/account/llm-keys`, `POST /api/account/llm-keys/:provider/test`, `DELETE /api/account/llm-keys/:provider`
  - `GET/POST /api/account/cloud-agents`, `GET/PATCH/DELETE /api/account/cloud-agents/:id`
  - `POST /api/account/cloud-agents/:id/attachments`, `DELETE /api/account/cloud-agents/:id/attachments/:pageId`
  - `POST /api/account/cloud-agents/:id/prompt`, `GET /api/account/cloud-agents/:id/history`, `POST /api/account/cloud-agents/:id/reset`
- **Page endpoints:**
  - `GET /_tendril/agents` — lists workspace agents, hosted MCP connections, attached `cloud_agents`, and `page_ai` status.
  - `GET/POST /_tendril/agents/cloud` and `POST /_tendril/agents/cloud/:handle` — invoke an attached Cloud Agent directly from a page.
- **One-click approval action for coding agents:** `tendril account action cloud_agent.attach`.

---

## 3. Models, BYOK & Cost-Safe Metering

Cloud Agents and Page AI Compute share one monthly **Hosted AI Compute Units** pool:

- **Pro ($12/mo):** 3 Cloud Agents + Page AI Compute + **500 hosted AI units/mo** ($2/100 PAYG) + **unlimited BYOK (0 hosted units)**
- **Team ($49/mo):** 15 Cloud Agents + Page AI Compute + **2,500 hosted AI units/mo** ($1.50/100 PAYG) + **unlimited BYOK (0 hosted units)**
- **Self-Hosted:** Unlimited.

### Included Hosted Cloudflare Workers AI Models
- **Chat / JSON / Reasoning:** `@cf/openai/gpt-oss-120b` (default), `@cf/qwen/qwen3-30b-a3b-fp8`, `@cf/zai-org/glm-4.7-flash`, `@cf/deepseek-ai/deepseek-r1-distill-qwen-32b`
- **Vision / Multimodal:** `@cf/meta/llama-4-scout-17b-16e-instruct`
- **Embeddings (`sqlite-vec`):** `@cf/baai/bge-m3`, `@cf/baai/bge-small-en-v1.5`
- **Speech-to-Text:** `@cf/openai/whisper-large-v3-turbo`

### Encrypted BYOK Providers (0 Hosted Units)
Save API keys encrypted at rest (HKDF-SHA256 + AES-256-GCM, SSRF-validated HTTPS custom URLs) for **`anthropic`**, **`openai`**, **`google`**, **`openrouter`**, **`cloudflare-ai-gateway`**, or **`openai-compatible`**. When a page uses a chat-only BYOK provider like Anthropic, non-chat tasks (`embed`, `audio`) automatically fall back to hosted Workers AI if enabled.

### How Hosted Units Scale
Normal calls (`4k` input / `1k` output, `decide`, `embed`, `transcribe`) charge **1 unit**. Large-context prompts or multi-round Cloud Agent turns scale proportionally (`ceil(estimatedCostUsd / $0.008)`) so heavy workloads remain predictable and sustainable without hard-blocking long contexts.
