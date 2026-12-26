/**
 * Service orchestration for opt-in stateless Page AI Compute (`/_tendril/ai/*`).
 *
 * - Off by default on every tendril; always disabled in Paranoid mode.
 * - Requires Pro, Team, or Self-Hosted plan (same entitlement pool as Cloud Agents).
 * - Supports both Hosted Workers AI (cost-safe unit metering <= $0.008 COGS/unit)
 *   and encrypted account BYOK keys (`account_llm_keys`, 0 hosted units).
 * - Enforces caller policy (`owner_only` | `members` | `visitors`) and an atomic
 *   per-page daily unit cap (`page_ai_usage_daily`) to protect owners from loops.
 */
import { accountIsPageMember, currentPrincipal, type PagePrincipal } from "../access";
import {
  canConsumeCloudAgentTurn,
  getAccountEntitlements,
  quotaError,
  recordAccountUsage,
} from "../billing/entitlements";
import { isByokProvider, validateModelId, type CloudAgentProviderId } from "../cloud-agents/types";
import type { Env } from "../env";
import { HttpError, isPlainObject, json, readJson } from "../http";
import { TENDRIL_ID_RE } from "../ids";
import { pageLogParanoid } from "../log-service";
import type { Tendril } from "../tendril";
import {
  preflightUnits,
  runAudioCompute,
  runChatCompute,
  runChatComputeStream,
  runDecideCompute,
  runEmbedCompute,
  runImageCompute,
  type PageAiResultEnvelope,
} from "./compute";
import {
  PAGE_AI_CURATED_MODELS,
  parsePageAiTasks,
  providerSupportsTaskNatively,
  validatePageAiCallerPolicy,
  validatePageAiDailyCap,
  validatePageAiProvider,
  validateTaskModel,
  type PageAiCallerPolicy,
  type PageAiConfigRecord,
  type PageAiConfigSummary,
  type PageAiTaskKind,
} from "./types";

const DAY_MS = 86_400_000;
const RETAIN_MS = 7 * DAY_MS;

function utcDayKey(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

interface ConfigJoinRow extends PageAiConfigRecord {
  page_name: string | null;
  units_used_today: number | null;
}

function toSummary(row: ConfigJoinRow): PageAiConfigSummary {
  return {
    page_id: row.page_id,
    page_name: row.page_name ?? null,
    enabled: row.enabled !== 0,
    provider: row.provider,
    is_byok: isByokProvider(row.provider),
    models: {
      chat: row.default_chat_model,
      decide: row.default_decide_model,
      image: row.default_image_model,
      embed: row.default_embed_model,
      audio: row.default_audio_model,
    },
    tasks: parsePageAiTasks(row.tasks_json),
    caller_policy: row.caller_policy,
    daily_unit_cap: row.daily_unit_cap,
    allow_model_override: row.allow_model_override !== 0,
    units_used_today: row.units_used_today ?? 0,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** List all Page AI Compute configurations owned by an account. */
export async function listAccountPageAiConfigs(env: Env, accountId: string): Promise<PageAiConfigSummary[]> {
  if (!env.ACCOUNTS) return [];
  const today = utcDayKey();
  const rows = await env.ACCOUNTS.prepare(
    `SELECT c.*, t.name AS page_name, COALESCE(u.units_used, 0) AS units_used_today
     FROM page_ai_configs c
     LEFT JOIN tendrils t ON t.id = c.page_id
     LEFT JOIN page_ai_usage_daily u ON u.page_id = c.page_id AND u.day_utc = ?
     WHERE c.account_id = ?
     ORDER BY c.updated_at DESC`,
  ).bind(today, accountId).all<ConfigJoinRow>();
  return rows.results.map(toSummary);
}

/** Get a single owned page's Page AI Compute configuration. */
export async function getAccountPageAiConfig(
  env: Env,
  accountId: string,
  pageId: string,
): Promise<PageAiConfigSummary | null> {
  if (!env.ACCOUNTS || !TENDRIL_ID_RE.test(pageId)) return null;
  const today = utcDayKey();
  const row = await env.ACCOUNTS.prepare(
    `SELECT c.*, t.name AS page_name, COALESCE(u.units_used, 0) AS units_used_today
     FROM page_ai_configs c
     LEFT JOIN tendrils t ON t.id = c.page_id
     LEFT JOIN page_ai_usage_daily u ON u.page_id = c.page_id AND u.day_utc = ?
     WHERE c.page_id = ? AND c.account_id = ?`,
  ).bind(today, pageId, accountId).first<ConfigJoinRow>();
  return row ? toSummary(row) : null;
}

export interface UpsertPageAiConfigInput {
  enabled?: unknown;
  provider?: unknown;
  models?: unknown;
  chatModel?: unknown;
  decideModel?: unknown;
  imageModel?: unknown;
  embedModel?: unknown;
  audioModel?: unknown;
  tasks?: unknown;
  callerPolicy?: unknown;
  dailyUnitCap?: unknown;
  allowModelOverride?: unknown;
}

/** Enable or update stateless Page AI Compute on an owned tendril. */
export async function upsertPageAiConfig(
  env: Env,
  accountId: string,
  pageId: string,
  input: UpsertPageAiConfigInput,
): Promise<PageAiConfigSummary> {
  if (!env.ACCOUNTS) throw new HttpError(503, "unavailable", "Accounts database is not configured.");
  if (!TENDRIL_ID_RE.test(pageId)) throw new HttpError(400, "invalid_page_id", "Provide a valid 12-character tendril ID.");

  const [ent, page] = await Promise.all([
    getAccountEntitlements(env, accountId),
    env.ACCOUNTS.prepare("SELECT id, owner_account, state FROM tendrils WHERE id = ?")
      .bind(pageId)
      .first<{ id: string; owner_account: string | null; state: string }>(),
  ]);

  if (!page || page.owner_account !== accountId) {
    throw new HttpError(404, "page_not_found", "Tendril not found under your account.");
  }
  if (page.state !== "active") {
    throw new HttpError(409, "page_not_active", "Restore this archived tendril before enabling Page AI Compute.");
  }

  const premiumAllowed = ent.unlimitedHost || ent.quotas.cloudAgents === null || ent.quotas.cloudAgents > 0;
  if (!premiumAllowed) {
    throw quotaError({
      env,
      status: 402,
      quota: "cloud_agents",
      plan: ent.plan,
      used: 0,
      limit: 0,
      resetsAt: null,
      message: "Page AI Compute requires a Pro or Team plan (or self-hosting). Upgrade to enable hosted Workers AI or BYOK compute APIs inside your tendrils.",
      localAlternative: "On Free, you can still run local peer inference (`servePeerInference`) from your own machine at no host cost.",
    });
  }

  const provider = validatePageAiProvider(input.provider);
  if (isByokProvider(provider) && !ent.quotas.cloudAgentByok) {
    throw new HttpError(402, "byok_plan_required", "BYOK provider keys require a Pro or Team plan.");
  }

  const modelsObj = isPlainObject(input.models) ? input.models : {};
  const chatModel = validateTaskModel(provider, "chat", input.chatModel ?? modelsObj.chat);
  const decideModel = validateTaskModel(provider, "decide", input.decideModel ?? modelsObj.decide);
  const imageModel = validateTaskModel(provider, "image", input.imageModel ?? modelsObj.image);
  const embedModel = validateTaskModel(provider, "embed", input.embedModel ?? modelsObj.embed);
  const audioModel = validateTaskModel(provider, "audio", input.audioModel ?? modelsObj.audio);
  const tasks = parsePageAiTasks(input.tasks);
  const callerPolicy = validatePageAiCallerPolicy(input.callerPolicy);
  const dailyUnitCap = validatePageAiDailyCap(input.dailyUnitCap);
  const enabled = input.enabled === false ? 0 : 1;
  const allowModelOverride = input.allowModelOverride === false ? 0 : 1;
  const now = Date.now();

  await env.ACCOUNTS.prepare(
    `INSERT INTO page_ai_configs
      (page_id, account_id, enabled, provider, default_chat_model, default_decide_model, default_image_model, default_embed_model, default_audio_model, tasks_json, caller_policy, daily_unit_cap, allow_model_override, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(page_id) DO UPDATE SET
       enabled = excluded.enabled,
       provider = excluded.provider,
       default_chat_model = excluded.default_chat_model,
       default_decide_model = excluded.default_decide_model,
       default_image_model = excluded.default_image_model,
       default_embed_model = excluded.default_embed_model,
       default_audio_model = excluded.default_audio_model,
       tasks_json = excluded.tasks_json,
       caller_policy = excluded.caller_policy,
       daily_unit_cap = excluded.daily_unit_cap,
       allow_model_override = excluded.allow_model_override,
       updated_at = excluded.updated_at`,
  ).bind(
    pageId, accountId, enabled, provider,
    chatModel, decideModel, imageModel, embedModel, audioModel,
    JSON.stringify(tasks), callerPolicy, dailyUnitCap, allowModelOverride, now, now,
  ).run();

  return (await getAccountPageAiConfig(env, accountId, pageId))!;
}

/** Disable and remove Page AI Compute config for an owned tendril. */
export async function deletePageAiConfig(env: Env, accountId: string, pageId: string): Promise<boolean> {
  if (!env.ACCOUNTS || !TENDRIL_ID_RE.test(pageId)) return false;
  const res = await env.ACCOUNTS.prepare(
    "DELETE FROM page_ai_configs WHERE page_id = ? AND account_id = ?",
  ).bind(pageId, accountId).run();
  return Boolean(res.meta?.changes);
}

function isAllowedCaller(
  t: Tendril,
  ownerAccount: string | null,
  policy: PageAiCallerPolicy,
  principal: PagePrincipal,
  key: string | undefined,
): boolean {
  if (policy === "visitors") {
    return Boolean(principal.role !== "display" && currentPrincipal(t, principal, key));
  }
  const signedIn = Boolean(principal.accountId && principal.sessionHash && principal.role !== "display" && currentPrincipal(t, principal, key));
  if (!signedIn) return false;
  if (ownerAccount && principal.accountId === ownerAccount) return true;
  if (policy === "owner_only") return false;
  return accountIsPageMember(t, principal.accountId!);
}

/** Atomically reserve `units` against the page's daily cap (`page_ai_usage_daily`). */
async function reserveDailyUnits(
  db: D1Database,
  pageId: string,
  dayUtc: string,
  units: number,
  dailyCap: number,
  now: number,
): Promise<boolean> {
  const charge = Math.max(0, Math.floor(units));
  // Even BYOK calls count 1 call toward the daily cap as a runaway-loop circuit breaker (charge >= 1).
  const effective = Math.max(1, charge);
  const row = await db.prepare(
    `INSERT INTO page_ai_usage_daily (page_id, day_utc, units_used, calls_count, updated_at)
     SELECT ?1, ?2, ?3, 1, ?4 WHERE ?3 <= ?5
     ON CONFLICT(page_id, day_utc) DO UPDATE SET
       units_used = page_ai_usage_daily.units_used + excluded.units_used,
       calls_count = page_ai_usage_daily.calls_count + 1,
       updated_at = excluded.updated_at
     WHERE page_ai_usage_daily.units_used + excluded.units_used <= ?5
     RETURNING units_used`,
  ).bind(pageId, dayUtc, effective, now, dailyCap).first<{ units_used: number }>();
  return row !== null;
}

/** Adjust reserved daily units up or down after actual model token usage is known. */
async function settleDailyUnits(
  db: D1Database,
  pageId: string,
  dayUtc: string,
  deltaUnits: number,
  now: number,
): Promise<void> {
  if (deltaUnits === 0) return;
  await db.prepare(
    `UPDATE page_ai_usage_daily
     SET units_used = MAX(0, units_used + ?), updated_at = ?
     WHERE page_id = ? AND day_utc = ?`,
  ).bind(deltaUnits, now, pageId, dayUtc).run().catch(() => {});
}

function normalizeTaskSlug(slug: string): PageAiTaskKind | null {
  switch (slug) {
    case "chat": return "chat";
    case "decide":
    case "classify": return "decide";
    case "image":
    case "images": return "image";
    case "embed":
    case "embeddings": return "embed";
    case "audio":
    case "transcribe": return "audio";
    default: return null;
  }
}

function effectiveProviderForTask(
  config: PageAiConfigRecord,
  task: PageAiTaskKind,
  requestedProvider?: unknown,
): CloudAgentProviderId {
  if (requestedProvider === "workers-ai") return "workers-ai";
  if (providerSupportsTaskNatively(config.provider, task)) return config.provider;
  return "workers-ai";
}

function configuredModelForTask(config: PageAiConfigRecord, task: PageAiTaskKind): string {
  switch (task) {
    case "chat": return config.default_chat_model;
    case "decide": return config.default_decide_model;
    case "image": return config.default_image_model;
    case "embed": return config.default_embed_model;
    case "audio": return config.default_audio_model;
  }
}

/**
 * Unified page handler for `GET /_tendril/ai` and `POST /_tendril/ai/:task`.
 * Stateless, harness-independent LLM / decision / image / embedding / audio compute.
 */
export async function handlePageAi(
  t: Tendril,
  req: Request,
  _url: URL,
  principal: PagePrincipal,
  key: string | undefined,
  taskSlug: string | null,
): Promise<Response> {
  if (req.method !== "GET" && req.method !== "POST") {
    throw new HttpError(405, "method_not_allowed");
  }
  if (await pageLogParanoid(t)) {
    if (req.method === "GET") {
      return json({ available: false, reason: "paranoid_mode" });
    }
    throw new HttpError(403, "paranoid_mode", "Page AI Compute is disabled on Paranoid pages.");
  }

  const ownerAccount = t.db.get<string | null>("owner_account", null);
  if (!ownerAccount || !t.env.ACCOUNTS) {
    if (req.method === "GET") return json({ available: false, reason: "unclaimed_page" });
    throw new HttpError(403, "unclaimed_page", "Page AI Compute requires a claimed page owned by a Pro or Team account.");
  }

  const today = utcDayKey(t.now());
  const row = await t.env.ACCOUNTS.prepare(
    `SELECT c.*, t.name AS page_name, COALESCE(u.units_used, 0) AS units_used_today
     FROM page_ai_configs c
     LEFT JOIN tendrils t ON t.id = c.page_id
     LEFT JOIN page_ai_usage_daily u ON u.page_id = c.page_id AND u.day_utc = ?
     WHERE c.page_id = ? AND c.account_id = ?`,
  ).bind(today, t.tid, ownerAccount).first<ConfigJoinRow>();

  if (!row || !row.enabled) {
    if (req.method === "GET") return json({ available: false, reason: "disabled" });
    throw new HttpError(404, "page_ai_disabled", "Page AI Compute is not enabled on this tendril. Enable it at /dashboard/cloud-agents.");
  }

  const ent = await getAccountEntitlements(t.env, ownerAccount, t.now());
  const premiumAllowed = ent.unlimitedHost || ent.quotas.cloudAgents === null || ent.quotas.cloudAgents > 0;
  if (!premiumAllowed) {
    if (req.method === "GET") return json({ available: false, reason: "premium_required" });
    throw new HttpError(402, "premium_required", "Page AI Compute requires an active Pro or Team plan.");
  }

  if (!isAllowedCaller(t, ownerAccount, row.caller_policy, principal, key)) {
    if (req.method === "GET") return json({ available: false, reason: "caller_not_permitted", callerPolicy: row.caller_policy });
    throw new HttpError(403, "caller_not_permitted", `This page's AI Compute policy (${row.caller_policy}) does not allow this caller.`);
  }

  const tasks = parsePageAiTasks(row.tasks_json);
  const usedToday = row.units_used_today ?? 0;

  if (req.method === "GET") {
    return json({
      available: true,
      pageId: t.tid,
      provider: row.provider,
      isByok: isByokProvider(row.provider),
      callerPolicy: row.caller_policy,
      allowModelOverride: row.allow_model_override !== 0,
      dailyUnitCap: row.daily_unit_cap,
      unitsUsedToday: usedToday,
      remainingToday: Math.max(0, row.daily_unit_cap - usedToday),
      tasks,
      effectiveProviders: {
        chat: effectiveProviderForTask(row, "chat"),
        decide: effectiveProviderForTask(row, "decide"),
        image: effectiveProviderForTask(row, "image"),
        embed: effectiveProviderForTask(row, "embed"),
        audio: effectiveProviderForTask(row, "audio"),
      },
      models: {
        chat: row.default_chat_model,
        decide: row.default_decide_model,
        image: row.default_image_model,
        embed: row.default_embed_model,
        audio: row.default_audio_model,
      },
      catalog: PAGE_AI_CURATED_MODELS,
    });
  }

  const task = taskSlug ? normalizeTaskSlug(taskSlug) : null;
  if (!task) {
    throw new HttpError(404, "unknown_ai_task", "Use /_tendril/ai/chat, /decide, /image, /embed, or /transcribe.");
  }
  if (!tasks[task]) {
    throw new HttpError(403, "task_disabled", `The "${task}" AI task is disabled on this tendril.`);
  }

  const maxBodyBytes = task === "audio" ? 14 * 1024 * 1024 : 8 * 1024 * 1024;
  const body = await readJson(req, maxBodyBytes);
  if (!isPlainObject(body)) throw new HttpError(400, "invalid_body", "Expected JSON object.");

  const provider = effectiveProviderForTask(row, task, body.provider);
  const isByok = isByokProvider(provider);
  if (isByok && !ent.quotas.cloudAgentByok) {
    throw new HttpError(402, "byok_plan_required", "BYOK compute requires a Pro or Team plan.");
  }

  let modelId = configuredModelForTask(row, task);
  if (typeof body.model === "string" && body.model.trim()) {
    if (!row.allow_model_override) {
      throw new HttpError(403, "model_override_disabled", "This page does not allow overriding its configured AI model.");
    }
    modelId = validateModelId(provider, body.model.trim());
  }

  const estUnits = preflightUnits(provider, modelId, task, body);
  const monthlyCheck = canConsumeCloudAgentTurn(ent, isByok, Math.max(1, estUnits));
  if (!monthlyCheck.allowed) {
    throw quotaError({
      env: t.env,
      status: isByok ? 402 : 429,
      quota: "cloud_agent_turns",
      plan: ent.plan,
      used: ent.usage.cloudAgentTurns,
      limit: ent.quotas.cloudAgentHostedTurnsPerMonth ?? 0,
      resetsAt: ent.usage.resetsAt,
      message: isByok
        ? "BYOK AI compute requires a Pro or Team plan."
        : `Monthly hosted AI compute limit reached (${ent.usage.cloudAgentTurns} of ${ent.quotas.cloudAgentHostedTurnsPerMonth ?? 0} units on ${ent.plan}).`,
      localAlternative: "Switch this page to your encrypted BYOK key (0 hosted units), enable Pay-As-You-Go, or use local peer inference.",
    });
  }

  const now = t.now();
  const reservedUnits = Math.max(1, estUnits);
  const reservedDaily = await reserveDailyUnits(t.env.ACCOUNTS, t.tid, today, reservedUnits, row.daily_unit_cap, now);
  if (!reservedDaily) {
    throw new HttpError(
      429,
      "page_ai_daily_cap_exceeded",
      `This page reached its daily AI Compute cap (${row.daily_unit_cap} units/day).`,
      { resetsAt: new Date((Math.floor(now / DAY_MS) + 1) * DAY_MS).toISOString() },
      { "Retry-After": "60" },
    );
  }

  const execCtx = {
    env: t.env,
    ownerAccountId: ownerAccount,
    provider,
    modelId,
    allowByok: ent.quotas.cloudAgentByok,
  };

  if (task === "chat" && body.stream === true) {
    return runChatComputeStream(execCtx, body, {
      signal: req.signal,
      onSettle: async unitsCharged => {
        const billedDaily = Math.max(1, unitsCharged);
        if (billedDaily !== reservedUnits) {
          await settleDailyUnits(t.env.ACCOUNTS, t.tid, today, billedDaily - reservedUnits, Date.now());
        }
        if (!isByok && unitsCharged > 0) {
          await recordAccountUsage(t.env, ownerAccount, { cloudAgentTurns: unitsCharged }, now).catch(err => {
            console.error("Failed to record streamed Page AI compute units", err);
          });
        }
      },
      onFail: async () => {
        await settleDailyUnits(t.env.ACCOUNTS, t.tid, today, -reservedUnits, Date.now());
      },
    });
  }

  let result: PageAiResultEnvelope;
  try {
    switch (task) {
      case "chat":
        result = await runChatCompute(execCtx, body, req.signal);
        break;
      case "decide":
        result = await runDecideCompute(execCtx, body, req.signal);
        break;
      case "image":
        result = await runImageCompute(execCtx, body, req.signal);
        break;
      case "embed":
        result = await runEmbedCompute(execCtx, body, req.signal);
        break;
      case "audio":
        result = await runAudioCompute(execCtx, body, req.signal);
        break;
    }
  } catch (err) {
    // Refund reserved daily units on failed upstream/validation call
    await settleDailyUnits(t.env.ACCOUNTS, t.tid, today, -reservedUnits, Date.now());
    throw err;
  }

  // Reconcile actual billed units vs pre-flight reservation
  const billedDaily = Math.max(1, result.unitsCharged);
  if (billedDaily !== reservedUnits) {
    await settleDailyUnits(t.env.ACCOUNTS, t.tid, today, billedDaily - reservedUnits, Date.now());
  }
  if (!isByok && result.unitsCharged > 0) {
    await recordAccountUsage(t.env, ownerAccount, { cloudAgentTurns: result.unitsCharged }, now).catch(err => {
      console.error("Failed to record Page AI compute units", err);
    });
  }

  return json({
    ok: result.ok,
    task: result.task,
    provider: result.provider,
    model: result.model,
    isByok: result.isByok,
    unitsCharged: result.unitsCharged,
    ...(result.usage ? { usage: result.usage } : {}),
    ...result.payload,
  });
}

/** Daily pruning of old per-page AI daily counters (>7 days). */
export async function prunePageAiUsage(env: Env, now = Date.now()): Promise<void> {
  if (!env.ACCOUNTS) return;
  await env.ACCOUNTS.prepare("DELETE FROM page_ai_usage_daily WHERE updated_at < ?")
    .bind(now - RETAIN_MS)
    .run()
    .catch(() => {});
}
