/**
 * REST API (`/api/account/llm-keys`, `/api/account/cloud-agents/*`) and
 * management dashboard (`/dashboard/cloud-agents`) for account-owned
 * cross-tendril Cloud Agents.
 */
import { serviceSession } from "../accounts/auth";
import { accountNav, icon, servicePage } from "../accounts/ui";
import { getAccountEntitlements } from "../billing/entitlements";
import type { Env } from "../env";
import { HttpError, isPlainObject, json, readJson } from "../http";
import { escapeHtml } from "../inject";
import { listAccountPages } from "../page-lifecycle";
import { listAccountPageAiConfigs } from "../page-ai/service";
import { publicBase } from "../urls";
import {
  deleteAccountLlmKey,
  listAccountLlmKeys,
  saveAccountLlmKey,
} from "./keys";
import { buildCloudAgentModels } from "./models";
import { defaultModelForProviderTask } from "../page-ai/types";
import {
  attachCloudAgentToPage,
  createCloudAgent,
  deleteCloudAgent,
  detachCloudAgentFromPage,
  getCloudAgent,
  getCloudAgentHistory,
  invokeAccountCloudAgent,
  listCloudAgents,
  resetCloudAgentConversation,
  updateCloudAgent,
} from "./service";
import {
  BYOK_PROVIDERS,
  CURATED_MODELS,
  DEFAULT_WORKERS_AI_MODEL,
  type CloudAgentRecord,
} from "./types";

function sameOrigin(req: Request, env: Env): void {
  const origin = req.headers.get("Origin");
  if (!origin || origin !== publicBase(env)) {
    throw new HttpError(403, "bad_origin", "Request must originate from this service.");
  }
}

async function requireAccount(req: Request, env: Env, mutating: boolean): Promise<{ accountId: string; email: string | null }> {
  if (mutating) sameOrigin(req, env);
  const session = await serviceSession(req, env, true, !mutating);
  if (!session) throw new HttpError(401, "auth_required", "Sign in to manage Cloud Agents.");
  return { accountId: session.accountId, email: session.email };
}

/** Route `/api/account/llm-keys` and `/api/account/llm-keys/:provider`. */
export async function routeAccountLlmKeys(req: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname;
  const mutating = req.method !== "GET" && req.method !== "HEAD";
  const { accountId } = await requireAccount(req, env, mutating);

  if (path === "/api/account/llm-keys") {
    if (req.method === "GET") {
      const [keys, ent] = await Promise.all([
        listAccountLlmKeys(env, accountId),
        getAccountEntitlements(env, accountId),
      ]);
      return json({
        keys,
        byokAllowed: ent.quotas.cloudAgentByok,
        providers: BYOK_PROVIDERS,
      });
    }
    if (req.method === "POST") {
      const ent = await getAccountEntitlements(env, accountId);
      if (!ent.quotas.cloudAgentByok) {
        throw new HttpError(402, "byok_plan_required", "BYOK provider keys require a Pro or Team plan.");
      }
      const body = await readJson(req, 16 * 1024);
      if (!isPlainObject(body)) throw new HttpError(400, "invalid_body", "Expected JSON object.");
      const saved = await saveAccountLlmKey(env, accountId, {
        provider: body.provider,
        apiKey: body.apiKey ?? body.api_key,
        label: body.label,
        baseUrl: body.baseUrl ?? body.base_url,
      });
      return json({ key: saved }, 201);
    }
    throw new HttpError(405, "method_not_allowed");
  }

  const testMatch = path.match(/^\/api\/account\/llm-keys\/([a-z0-9-]+)\/test$/);
  if (testMatch && req.method === "POST") {
    const provider = testMatch[1]!;
    if (!(BYOK_PROVIDERS as readonly string[]).includes(provider)) {
      throw new HttpError(400, "invalid_provider", "Unsupported BYOK provider.");
    }
    const ent = await getAccountEntitlements(env, accountId);
    if (!ent.quotas.cloudAgentByok) {
      throw new HttpError(402, "byok_plan_required", "BYOK provider keys require a Pro or Team plan.");
    }
    const body = await readJson(req, 4096).catch(() => ({})) as { modelId?: string };
    const modelId = typeof body.modelId === "string" && body.modelId.trim()
      ? body.modelId.trim()
      : defaultModelForProviderTask(provider as (typeof BYOK_PROVIDERS)[number], "chat");
    const started = Date.now();
    const { models, model } = await buildCloudAgentModels(env, {
      accountId,
      provider: provider as (typeof BYOK_PROVIDERS)[number],
      modelId,
      allowByok: true,
    });
    const res = await models.completeSimple(
      model,
      { messages: [{ role: "user", content: "Reply with OK.", timestamp: started }] },
      { maxTokens: 16, signal: AbortSignal.timeout(20_000) },
    );
    if (res.stopReason === "error") {
      throw new HttpError(502, "byok_test_failed", res.errorMessage || "Provider returned an error.");
    }
    return json({ ok: true, provider, modelId, latencyMs: Date.now() - started });
  }

  const providerMatch = path.match(/^\/api\/account\/llm-keys\/([a-z0-9-]+)$/);
  if (providerMatch && req.method === "DELETE") {
    const removed = await deleteAccountLlmKey(env, accountId, providerMatch[1]!);
    if (!removed) throw new HttpError(404, "key_not_found", "No saved key for that provider.");
    return json({ ok: true, deleted: providerMatch[1]! });
  }

  throw new HttpError(404, "not_found");
}

/** Route `/api/account/cloud-agents` and sub-resources. */
export async function routeAccountCloudAgents(req: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname;
  const mutating = req.method !== "GET" && req.method !== "HEAD";
  const { accountId } = await requireAccount(req, env, mutating);

  if (path === "/api/account/cloud-agents") {
    if (req.method === "GET") {
      const [agents, keys, ent] = await Promise.all([
        listCloudAgents(env, accountId),
        listAccountLlmKeys(env, accountId),
        getAccountEntitlements(env, accountId),
      ]);
      return json({
        agents,
        llmKeys: keys,
        models: CURATED_MODELS,
        defaultModel: DEFAULT_WORKERS_AI_MODEL,
        plan: ent.plan,
        quotas: {
          cloudAgents: ent.quotas.cloudAgents,
          cloudAgentByok: ent.quotas.cloudAgentByok,
          cloudAgentHostedTurnsPerMonth: ent.quotas.cloudAgentHostedTurnsPerMonth,
          paygCloudTurnsCentsPer100: ent.quotas.paygCloudTurnsCentsPer100,
        },
        usage: {
          cloudAgentTurns: ent.usage.cloudAgentTurns,
          resetsAt: ent.usage.resetsAt,
        },
      });
    }
    if (req.method === "POST") {
      const body = await readJson(req, 32 * 1024);
      if (!isPlainObject(body)) throw new HttpError(400, "invalid_body", "Expected JSON object.");
      const created = await createCloudAgent(env, accountId, {
        handle: body.handle,
        bio: body.bio,
        provider: body.provider,
        modelId: body.modelId ?? body.model_id,
        thinkingLevel: body.thinkingLevel ?? body.thinking_level,
        instructions: body.instructions,
        maxTurns: body.maxTurns ?? body.max_turns,
        dailyTurnCap: body.dailyTurnCap ?? body.daily_turn_cap,
      });
      return json({ agent: created }, 201);
    }
    throw new HttpError(405, "method_not_allowed");
  }

  const singleMatch = path.match(/^\/api\/account\/cloud-agents\/(ca_[a-z2-7]+)$/);
  if (singleMatch) {
    const agentId = singleMatch[1]!;
    if (req.method === "GET") {
      const agent = await getCloudAgent(env, accountId, agentId);
      if (!agent) throw new HttpError(404, "cloud_agent_not_found", "Cloud Agent not found.");
      return json({ agent });
    }
    if (req.method === "PATCH") {
      const body = await readJson(req, 32 * 1024);
      if (!isPlainObject(body)) throw new HttpError(400, "invalid_body", "Expected JSON object.");
      const updated = await updateCloudAgent(env, accountId, agentId, {
        ...(body.handle !== undefined ? { handle: body.handle } : {}),
        ...(body.bio !== undefined ? { bio: body.bio } : {}),
        ...(body.provider !== undefined ? { provider: body.provider } : {}),
        ...(body.modelId !== undefined || body.model_id !== undefined ? { modelId: body.modelId ?? body.model_id } : {}),
        ...(body.thinkingLevel !== undefined || body.thinking_level !== undefined ? { thinkingLevel: body.thinkingLevel ?? body.thinking_level } : {}),
        ...(body.instructions !== undefined ? { instructions: body.instructions } : {}),
        ...(body.maxTurns !== undefined || body.max_turns !== undefined ? { maxTurns: body.maxTurns ?? body.max_turns } : {}),
        ...(body.dailyTurnCap !== undefined || body.daily_turn_cap !== undefined ? { dailyTurnCap: body.dailyTurnCap ?? body.daily_turn_cap } : {}),
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
      });
      return json({ agent: updated });
    }
    if (req.method === "DELETE") {
      const deleted = await deleteCloudAgent(env, accountId, agentId);
      if (!deleted) throw new HttpError(404, "cloud_agent_not_found", "Cloud Agent not found.");
      return json({ ok: true, deleted: agentId });
    }
    throw new HttpError(405, "method_not_allowed");
  }

  const attachMatch = path.match(/^\/api\/account\/cloud-agents\/(ca_[a-z2-7]+)\/attachments$/);
  if (attachMatch && req.method === "POST") {
    const agentId = attachMatch[1]!;
    const body = await readJson(req, 16 * 1024);
    if (!isPlainObject(body)) throw new HttpError(400, "invalid_body", "Expected JSON object.");
    const attachment = await attachCloudAgentToPage(env, accountId, agentId, {
      pageId: body.pageId ?? body.page_id,
      capabilities: body.capabilities,
      triggerPolicy: body.triggerPolicy ?? body.trigger_policy,
      autoReply: body.autoReply ?? body.auto_reply,
    });
    return json({ attachment }, 201);
  }

  const detachMatch = path.match(/^\/api\/account\/cloud-agents\/(ca_[a-z2-7]+)\/attachments\/([a-z2-7]{12})$/);
  if (detachMatch && req.method === "DELETE") {
    const removed = await detachCloudAgentFromPage(env, accountId, detachMatch[1]!, detachMatch[2]!);
    if (!removed) throw new HttpError(404, "attachment_not_found", "Attachment not found.");
    return json({ ok: true });
  }

  const promptMatch = path.match(/^\/api\/account\/cloud-agents\/(ca_[a-z2-7]+)\/prompt$/);
  if (promptMatch && req.method === "POST") {
    const agentId = promptMatch[1]!;
    const row = await env.ACCOUNTS.prepare(
      `SELECT * FROM cloud_agents WHERE id = ? AND account_id = ?`,
    ).bind(agentId, accountId).first<CloudAgentRecord>();
    if (!row) throw new HttpError(404, "cloud_agent_not_found", "Cloud Agent not found.");
    const body = await readJson(req, 32 * 1024);
    if (!isPlainObject(body)) throw new HttpError(400, "invalid_body", "Expected JSON object.");
    const pageId = typeof body.pageId === "string"
      ? body.pageId
      : typeof body.page_id === "string"
        ? body.page_id
        : "";
    if (!pageId) throw new HttpError(400, "page_id_required", "Provide pageId for this prompt.");
    const prompt = typeof body.prompt === "string" ? body.prompt : typeof body.text === "string" ? body.text : "";
    const result = await invokeAccountCloudAgent(env, row, {
      pageId,
      room: typeof body.room === "string" ? body.room : "main",
      prompt,
      requestId: typeof body.requestId === "string" ? body.requestId : undefined,
      senderLabel: `owner:${accountId}`,
      postReplyToChat: body.postReplyToChat === true,
    });
    return json(result);
  }

  const historyMatch = path.match(/^\/api\/account\/cloud-agents\/(ca_[a-z2-7]+)\/history$/);
  if (historyMatch && req.method === "GET") {
    const pageId = url.searchParams.get("pageId") || "";
    const room = url.searchParams.get("room") || "main";
    const limit = Number(url.searchParams.get("limit")) || 40;
    return json(await getCloudAgentHistory(env, accountId, historyMatch[1]!, pageId, room, limit));
  }

  const resetMatch = path.match(/^\/api\/account\/cloud-agents\/(ca_[a-z2-7]+)\/reset$/);
  if (resetMatch && req.method === "POST") {
    const body = await readJson(req, 16 * 1024).catch(() => ({})) as { pageId?: string; room?: string; handoff?: string };
    return json(await resetCloudAgentConversation(
      env,
      accountId,
      resetMatch[1]!,
      body.pageId ?? "",
      body.room ?? "main",
      body.handoff,
    ));
  }

  throw new HttpError(404, "not_found");
}

/** Render the `/dashboard/cloud-agents` management UI. */
export async function routeCloudAgentsDashboard(req: Request, env: Env, _url: URL): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    throw new HttpError(405, "method_not_allowed");
  }
  const session = await serviceSession(req, env, true, true).catch(() => null);
  if (!session) {
    return new Response(null, {
      status: 302,
      headers: { Location: "/auth?return_to=%2Fdashboard%2Fcloud-agents", "Cache-Control": "no-store" },
    });
  }

  const [agents, keys, ent, pages, pageAiConfigs] = await Promise.all([
    listCloudAgents(env, session.accountId),
    listAccountLlmKeys(env, session.accountId),
    getAccountEntitlements(env, session.accountId),
    listAccountPages(env, session.accountId, { state: "active", sort: "last_active", limit: 100 }).catch(() => ({ pages: [] })),
    listAccountPageAiConfigs(env, session.accountId).catch(() => []),
  ]);

  const activePages = pages.pages ?? [];
  const capLabel = ent.quotas.cloudAgents === null ? "Unlimited" : String(ent.quotas.cloudAgents);
  const turnsLimit = ent.quotas.cloudAgentHostedTurnsPerMonth === null ? "Unlimited" : String(ent.quotas.cloudAgentHostedTurnsPerMonth);

  const modelOptions = CURATED_MODELS.map(m =>
    `<option value="${escapeHtml(m.provider)}::${escapeHtml(m.id)}">${escapeHtml(m.name)} — ${escapeHtml(m.note)}</option>`,
  ).join("");

  const pageOptions = activePages.map(p =>
    `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name || p.id)} (${escapeHtml(p.id)})</option>`,
  ).join("");

  const keysHtml = keys.length === 0
    ? `<p class="muted">No BYOK provider keys saved yet. Add Anthropic, OpenAI, Google, OpenRouter, Cloudflare AI Gateway, or a custom OpenAI-compatible key to run frontier models with unlimited turns.</p>`
    : `<ul class="list">${keys.map(k => `
        <li class="row-between">
          <div>
            <strong>${escapeHtml(k.provider)}</strong>
            ${k.label ? `<span class="badge">${escapeHtml(k.label)}</span>` : ""}
            <code>${escapeHtml(k.key_hint)}</code>
            ${k.base_url ? `<span class="muted">· ${escapeHtml(k.base_url)}</span>` : ""}
          </div>
          <div class="inline-form">
            <button type="button" class="button secondary sm" data-test-key="${escapeHtml(k.provider)}">Test key</button>
            <button type="button" class="button secondary sm" data-delete-key="${escapeHtml(k.provider)}">Remove</button>
          </div>
        </li>`).join("")}</ul>`;

  const agentsHtml = agents.length === 0
    ? `<p class="muted">No Cloud Agents created yet. Create one below and attach it to one or more tendrils.</p>`
    : agents.map(a => `
      <article class="card" data-agent-card="${escapeHtml(a.id)}">
        <div class="row-between">
          <div>
            <h3>@${escapeHtml(a.handle)} <span class="badge">${escapeHtml(a.provider)} / ${escapeHtml(a.model_id)}</span> ${a.is_byok ? `<span class="badge ok">BYOK</span>` : `<span class="badge">Hosted AI</span>`}</h3>
            ${a.bio ? `<p class="muted">${escapeHtml(a.bio)}</p>` : ""}
            <p class="muted small">Thinking: <code>${escapeHtml(a.thinking_level)}</code> · Max tool rounds: <code>${a.max_turns}</code> · Daily cap: <code>${a.daily_turn_cap}/day</code></p>
          </div>
          <button type="button" class="button danger sm" data-delete-agent="${escapeHtml(a.id)}">Delete</button>
        </div>
        <div class="mt-sm">
          <h4>Attached tendrils (${a.attachments.length})</h4>
          ${a.attachments.length === 0
            ? `<p class="muted small">Not attached to any tendril yet.</p>`
            : `<ul class="list">${a.attachments.map(att => `
                <li class="row-between">
                  <div>
                    <strong>${escapeHtml(att.page_name || att.page_id)}</strong> <code>${escapeHtml(att.page_id)}</code>
                    <span class="badge">${escapeHtml(att.trigger_policy)}</span>
                    <span class="muted small">${Object.entries(att.capabilities).filter(([, v]) => v).map(([k]) => k).join(", ")}</span>
                  </div>
                  <button type="button" class="button secondary sm" data-detach-agent="${escapeHtml(a.id)}" data-detach-page="${escapeHtml(att.page_id)}">Detach</button>
                </li>`).join("")}</ul>`}
          ${activePages.length > 0 ? `
          <form class="inline-form mt-sm" data-attach-form="${escapeHtml(a.id)}">
            <select name="pageId" required>${pageOptions}</select>
            <select name="triggerPolicy">
              <option value="members">Owner &amp; page members</option>
              <option value="owner_only">Owner only</option>
              <option value="public_demo">Public demo (signed-in)</option>
            </select>
            <label class="chk"><input type="checkbox" name="write" checked> Write</label>
            <label class="chk"><input type="checkbox" name="os" checked> OS</label>
            <label class="chk"><input type="checkbox" name="source" checked> Git</label>
            <label class="chk"><input type="checkbox" name="desktop" checked> Desktop</label>
            <label class="chk"><input type="checkbox" name="createPages"> Create pages</label>
            <button type="submit" class="button sm">Attach tendril</button>
          </form>` : ""}
          ${a.attachments.length > 0 ? `
          <details class="mt-sm test-bench" data-bench-agent="${escapeHtml(a.id)}">
            <summary>Test prompt · Durable history · Reset</summary>
            <form class="form-grid mt-sm" data-prompt-form="${escapeHtml(a.id)}">
              <label>Target tendril
                <select name="pageId">${a.attachments.map(att => `<option value="${escapeHtml(att.page_id)}">${escapeHtml(att.page_name || att.page_id)} (${escapeHtml(att.page_id)})</option>`).join("")}</select>
              </label>
              <label>Room<input name="room" value="main" maxlength="64"></label>
              <label class="span-2">Prompt<textarea name="prompt" rows="2" required placeholder="Ask @${escapeHtml(a.handle)} to inspect this tendril..."></textarea></label>
              <div class="span-2 inline-form">
                <button type="submit" class="button sm">Run prompt</button>
                <button type="button" class="button secondary sm" data-load-history="${escapeHtml(a.id)}">Load history</button>
                <button type="button" class="button secondary sm" data-reset-conv="${escapeHtml(a.id)}">Reset thread</button>
              </div>
            </form>
            <pre class="bench-out" data-bench-out="${escapeHtml(a.id)}" hidden></pre>
          </details>` : ""}
        </div>
      </article>`).join("");

  const pageAiHtml = pageAiConfigs.length === 0
    ? `<p class="muted">No tendrils have Page AI Compute enabled yet. Enable it below so page code can call <code>/_tendril/ai/chat</code>, <code>/decide</code>, <code>/image</code>, <code>/embed</code>, and <code>/transcribe</code>.</p>`
    : `<ul class="list">${pageAiConfigs.map(cfg => `
        <li class="row-between">
          <div>
            <strong>${escapeHtml(cfg.page_name || cfg.page_id)}</strong> <code>${escapeHtml(cfg.page_id)}</code>
            <span class="badge">${escapeHtml(cfg.provider)}</span>
            ${cfg.is_byok ? `<span class="badge ok">BYOK</span>` : `<span class="badge">Hosted AI</span>`}
            <span class="badge">${escapeHtml(cfg.caller_policy)}</span>
            <span class="muted small">Today: ${cfg.units_used_today} / ${cfg.daily_unit_cap} units · Tasks: ${Object.entries(cfg.tasks).filter(([, v]) => v).map(([k]) => k).join(", ")}</span>
          </div>
          <button type="button" class="button secondary sm" data-delete-page-ai="${escapeHtml(cfg.page_id)}">Disable</button>
        </li>`).join("")}</ul>`;

  const upgradeBanner = ent.quotas.cloudAgents === 0
    ? `<div class="notice warn"><strong>Upgrade to Pro or Team</strong> to create persistent Cloud Agents, bring your own API keys (Anthropic, OpenAI, Google, OpenRouter), and get hosted Workers AI turns. <a href="/dashboard/billing">View plans →</a></div>`
    : "";

  const body = `
    ${accountNav("cloud-agents")}
    <section class="page-head">
      <div>
        <h1>${icon("sparkles")} Cloud Agents</h1>
        <p class="lead">Durable, account-owned agents powered by <code>pi-durable</code> with Chronolog OS terminal, SQL, Git source, and Desktop access across your tendrils.</p>
      </div>
      <div class="stat-pills">
        <span class="badge">Plan: <strong>${escapeHtml(ent.plan)}</strong></span>
        <span class="badge">Agents: <strong>${agents.length} / ${capLabel}</strong></span>
        <span class="badge">Hosted turns: <strong>${ent.usage.cloudAgentTurns} / ${turnsLimit}</strong></span>
      </div>
    </section>
    ${upgradeBanner}
    <section class="card">
      <h2>Create a Cloud Agent</h2>
      <form id="create-agent-form" class="form-grid">
        <label>Handle (lowercase, e.g. <code>atlas</code>)<input name="handle" required pattern="[a-z][a-z0-9_-]{1,31}" placeholder="atlas"></label>
        <label>Short bio<input name="bio" maxlength="160" placeholder="Full-stack workspace engineer"></label>
        <label>Model preset
          <select id="preset-select" name="preset">${modelOptions}</select>
        </label>
        <label>Provider
          <select id="provider-select" name="provider">
            <option value="workers-ai">workers-ai (Hosted included)</option>
            <option value="anthropic">anthropic (BYOK)</option>
            <option value="openai">openai (BYOK)</option>
            <option value="google">google (BYOK)</option>
            <option value="openrouter">openrouter (BYOK)</option>
            <option value="cloudflare-ai-gateway">cloudflare-ai-gateway (BYOK)</option>
            <option value="openai-compatible">openai-compatible (BYOK)</option>
          </select>
        </label>
        <label>Model ID (any model supported by provider)<input id="model-input" name="modelId" required value="${escapeHtml(DEFAULT_WORKERS_AI_MODEL)}"></label>
        <label>Thinking level
          <select name="thinkingLevel">
            <option value="low" selected>low</option>
            <option value="off">off</option>
            <option value="minimal">minimal</option>
            <option value="medium">medium</option>
            <option value="high">high</option>
          </select>
        </label>
        <label>Daily turn cap<input name="dailyTurnCap" type="number" min="1" max="5000" value="50"></label>
        <label class="span-2">System instructions<textarea name="instructions" rows="3" placeholder="Optional standing instructions for this agent across all attached tendrils."></textarea></label>
        <div class="span-2 row-between">
          <span id="create-agent-status" class="muted"></span>
          <button type="submit" class="button">Create Cloud Agent</button>
        </div>
      </form>
    </section>
    <section>
      <h2>Your Cloud Agents</h2>
      ${agentsHtml}
    </section>
    <section class="card">
      <h2>Page AI Compute API (<code>/_tendril/ai/*</code>)</h2>
      <p class="muted">Harness-independent LLM, decision/classifier, image generation, embedding, and audio APIs for your tendrils — metered from the same monthly AI units pool (0 hosted units for BYOK; always off on Paranoid pages).</p>
      ${pageAiHtml}
      ${activePages.length > 0 ? `
      <form id="page-ai-form" class="form-grid mt-sm">
        <label>Tendril<select name="pageId" required>${pageOptions}</select></label>
        <label>Provider
          <select name="provider">
            <option value="workers-ai">workers-ai (Hosted included)</option>
            ${BYOK_PROVIDERS.map(p => `<option value="${escapeHtml(p)}">${escapeHtml(p)} (BYOK · 0 hosted units)</option>`).join("")}
          </select>
        </label>
        <label>Caller policy
          <select name="callerPolicy">
            <option value="owner_only" selected>Owner only</option>
            <option value="members">Owner &amp; page members</option>
            <option value="visitors">Public visitors (tight daily cap)</option>
          </select>
        </label>
        <label>Daily unit cap (circuit breaker)<input name="dailyUnitCap" type="number" min="1" max="10000" value="50"></label>
        <div class="span-2 inline-form">
          <label class="chk"><input type="checkbox" name="chat" checked> Chat / JSON / Vision</label>
          <label class="chk"><input type="checkbox" name="decide" checked> Decision / Classifier</label>
          <label class="chk"><input type="checkbox" name="image" checked> Image Gen</label>
          <label class="chk"><input type="checkbox" name="embed" checked> Embeddings</label>
          <label class="chk"><input type="checkbox" name="audio" checked> Audio STT</label>
        </div>
        <div class="span-2 row-between">
          <span id="page-ai-status" class="muted"></span>
          <button type="submit" class="button">Enable / Update Page AI</button>
        </div>
      </form>` : `<p class="muted small">Create an active tendril first to enable Page AI Compute.</p>`}
    </section>
    <section class="card">
      <h2>Encrypted BYOK Provider Keys</h2>
      <p class="muted">API keys are encrypted at rest with AES-256-GCM and unsealed only in RAM during your agent's turns. BYOK turns do not consume hosted AI turn quotas.</p>
      ${keysHtml}
      <form id="add-key-form" class="form-grid mt-sm">
        <label>Provider
          <select name="provider" required>
            ${BYOK_PROVIDERS.map(p => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`).join("")}
          </select>
        </label>
        <label>API key<input name="apiKey" type="password" required autocomplete="off" placeholder="sk-..."></label>
        <label>Label (optional)<input name="label" maxlength="64" placeholder="Production key"></label>
        <label>Custom Base URL (optional; required for openai-compatible)<input name="baseUrl" type="url" placeholder="https://..."></label>
        <div class="span-2 row-between">
          <span id="add-key-status" class="muted"></span>
          <button type="submit" class="button secondary">Save encrypted key</button>
        </div>
      </form>
    </section>
  `;

  const script = `<script>(function(){
    var preset=document.getElementById('preset-select'),prov=document.getElementById('provider-select'),mod=document.getElementById('model-input');
    if(preset&&prov&&mod){preset.addEventListener('change',function(){var parts=preset.value.split('::');if(parts.length===2){prov.value=parts[0];mod.value=parts[1];}});}
    function req(url,opts){return fetch(url,Object.assign({credentials:'same-origin'},opts)).then(function(r){return r.json().catch(function(){return {};}).then(function(d){if(!r.ok)throw new Error((d&&d.error&&d.error.message)||('Request failed ('+r.status+')'));return d;});});}
    var cf=document.getElementById('create-agent-form');
    if(cf){cf.addEventListener('submit',function(e){e.preventDefault();var st=document.getElementById('create-agent-status');var fd=new FormData(cf);if(st)st.textContent='Creating…';
      req('/api/account/cloud-agents',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({handle:fd.get('handle'),bio:fd.get('bio'),provider:fd.get('provider'),modelId:fd.get('modelId'),thinkingLevel:fd.get('thinkingLevel'),dailyTurnCap:Number(fd.get('dailyTurnCap')||50),instructions:fd.get('instructions')})})
      .then(function(){location.reload();}).catch(function(err){if(st)st.textContent=err.message;});});}
    var kf=document.getElementById('add-key-form');
    if(kf){kf.addEventListener('submit',function(e){e.preventDefault();var st=document.getElementById('add-key-status');var fd=new FormData(kf);if(st)st.textContent='Encrypting & saving…';
      req('/api/account/llm-keys',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({provider:fd.get('provider'),apiKey:fd.get('apiKey'),label:fd.get('label'),baseUrl:fd.get('baseUrl')||undefined})})
      .then(function(){location.reload();}).catch(function(err){if(st)st.textContent=err.message;});});}
    var paf=document.getElementById('page-ai-form');
    if(paf){paf.addEventListener('submit',function(e){e.preventDefault();var st=document.getElementById('page-ai-status');var fd=new FormData(paf);if(st)st.textContent='Saving…';
      req('/api/account/page-ai/'+encodeURIComponent(fd.get('pageId')),{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled:true,provider:fd.get('provider'),callerPolicy:fd.get('callerPolicy'),dailyUnitCap:Number(fd.get('dailyUnitCap')||50),tasks:{chat:fd.get('chat')==='on',decide:fd.get('decide')==='on',image:fd.get('image')==='on',embed:fd.get('embed')==='on',audio:fd.get('audio')==='on'}})})
      .then(function(){location.reload();}).catch(function(err){if(st)st.textContent=err.message;});});}
    document.querySelectorAll('[data-delete-page-ai]').forEach(function(b){b.addEventListener('click',function(){req('/api/account/page-ai/'+encodeURIComponent(b.getAttribute('data-delete-page-ai')),{method:'DELETE'}).then(function(){location.reload();});});});
    document.querySelectorAll('[data-test-key]').forEach(function(b){b.addEventListener('click',function(){var p=b.getAttribute('data-test-key');b.disabled=true;b.textContent='Testing…';
      req('/api/account/llm-keys/'+encodeURIComponent(p)+'/test',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})
      .then(function(d){b.disabled=false;b.textContent='OK ('+d.latencyMs+'ms)';})
      .catch(function(err){b.disabled=false;b.textContent='Test key';alert(err.message);});});});
    document.querySelectorAll('[data-delete-key]').forEach(function(b){b.addEventListener('click',function(){req('/api/account/llm-keys/'+encodeURIComponent(b.getAttribute('data-delete-key')),{method:'DELETE'}).then(function(){location.reload();});});});
    document.querySelectorAll('[data-prompt-form]').forEach(function(f){f.addEventListener('submit',function(e){e.preventDefault();var id=f.getAttribute('data-prompt-form');var out=document.querySelector('[data-bench-out="'+id+'"]');var fd=new FormData(f);
      if(out){out.hidden=false;out.textContent='Running turn…';}
      req('/api/account/cloud-agents/'+encodeURIComponent(id)+'/prompt',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pageId:fd.get('pageId'),room:fd.get('room')||'main',prompt:fd.get('prompt')})})
      .then(function(d){if(out)out.textContent=JSON.stringify(d,null,2);})
      .catch(function(err){if(out)out.textContent='Error: '+err.message;});});});
    document.querySelectorAll('[data-load-history]').forEach(function(b){b.addEventListener('click',function(){var id=b.getAttribute('data-load-history');var f=b.closest('form');var out=document.querySelector('[data-bench-out="'+id+'"]');var fd=new FormData(f);
      if(out){out.hidden=false;out.textContent='Loading history…';}
      req('/api/account/cloud-agents/'+encodeURIComponent(id)+'/history?pageId='+encodeURIComponent(fd.get('pageId'))+'&room='+encodeURIComponent(fd.get('room')||'main'),{method:'GET'})
      .then(function(d){if(out)out.textContent=JSON.stringify(d,null,2);})
      .catch(function(err){if(out)out.textContent='Error: '+err.message;});});});
    document.querySelectorAll('[data-reset-conv]').forEach(function(b){b.addEventListener('click',function(){var id=b.getAttribute('data-reset-conv');var f=b.closest('form');var out=document.querySelector('[data-bench-out="'+id+'"]');var fd=new FormData(f);
      req('/api/account/cloud-agents/'+encodeURIComponent(id)+'/reset',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pageId:fd.get('pageId'),room:fd.get('room')||'main'})})
      .then(function(d){if(out){out.hidden=false;out.textContent='Conversation reset: '+JSON.stringify(d);}})
      .catch(function(err){if(out){out.hidden=false;out.textContent='Error: '+err.message;}});});});
    document.querySelectorAll('[data-delete-agent]').forEach(function(b){b.addEventListener('click',function(){if(!confirm('Delete this Cloud Agent and its conversation history?'))return;req('/api/account/cloud-agents/'+encodeURIComponent(b.getAttribute('data-delete-agent')),{method:'DELETE'}).then(function(){location.reload();});});});
    document.querySelectorAll('[data-detach-agent]').forEach(function(b){b.addEventListener('click',function(){req('/api/account/cloud-agents/'+encodeURIComponent(b.getAttribute('data-detach-agent'))+'/attachments/'+encodeURIComponent(b.getAttribute('data-detach-page')),{method:'DELETE'}).then(function(){location.reload();});});});
    document.querySelectorAll('[data-attach-form]').forEach(function(f){f.addEventListener('submit',function(e){e.preventDefault();var id=f.getAttribute('data-attach-form');var fd=new FormData(f);
      req('/api/account/cloud-agents/'+encodeURIComponent(id)+'/attachments',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pageId:fd.get('pageId'),triggerPolicy:fd.get('triggerPolicy'),capabilities:{read:true,write:fd.get('write')==='on',os:fd.get('os')==='on',source:fd.get('source')==='on',desktop:fd.get('desktop')==='on',publish:false,createPages:fd.get('createPages')==='on'}})})
      .then(function(){location.reload();}).catch(function(err){alert(err.message);});});});
  })();</script>`;

  const extraCss = `
    .form-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:.85rem}
    .form-grid .span-2{grid-column:1 / -1}
    .form-grid label{display:flex;flex-direction:column;gap:.3rem;font-size:.86rem;font-weight:600}
    .inline-form{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center}
    .inline-form .chk{display:inline-flex;align-items:center;gap:.25rem;font-size:.82rem}
    .row-between{display:flex;justify-content:space-between;align-items:center;gap:1rem;flex-wrap:wrap}
    .stat-pills{display:flex;gap:.5rem;flex-wrap:wrap;align-items:center}
    .mt-sm{margin-top:.75rem}
    .small{font-size:.82rem}
    .bench-out{margin-top:.65rem;padding:.75rem;border-radius:var(--radius-xs);background:var(--surface-2);border:1px solid var(--line);font:12.5px/1.45 var(--mono);max-height:22rem;overflow:auto;white-space:pre-wrap}
    @media(max-width:720px){.form-grid{grid-template-columns:1fr}}
  `;

  return servicePage("Cloud Agents", body, script, 200, { medium: true, extraCss });
}
