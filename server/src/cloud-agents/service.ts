/**
 * Core orchestration for account-owned cross-tendril Cloud Agents (`pi-durable`).
 *
 * Handles CRUD, cross-tendril attachments, trigger-policy authorization,
 * daily turn caps, hosted vs BYOK metering, idempotent turn deduplication,
 * and page-scoped invocation (`_tendril/agents/cloud` & `:handle`).
 */
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { accountIsPageMember, currentPrincipal, type PagePrincipal } from "../access";
import {
  canConsumeCloudAgentTurn,
  getAccountEntitlements,
  quotaError,
  recordAccountUsage,
} from "../billing/entitlements";
import { PLANS } from "../billing/plans";
import type { Env } from "../env";
import { HttpError, isPlainObject, json, readJson } from "../http";
import { randomB32, sha256Hex, TENDRIL_ID_RE } from "../ids";
import { accountPageRole, administers, openReads, openRolesOf, openWrites } from "../log-authority";
import { logServiceHost, pageLogId, pageLogParanoid, pageLogRegisters } from "../log-service";
import { bytesToHex } from "../mcp-crypto";
import { computeHostedAiUnits } from "../page-ai/pricing";
import { defaultModelForProviderTask } from "../page-ai/types";
import type { Tendril } from "../tendril";
import type { CloudAgentInvokePayload, CloudAgentInvokeResult } from "./durable-agent";
import {
  generateSealedCloudAgentIdentity,
  unsealCloudAgentIdentity,
} from "./keys";
import type { CloudAgentAttachmentTarget } from "./extension";
import {
  CURATED_MODELS,
  DEFAULT_CLOUD_AGENT_CAPABILITIES,
  DEFAULT_WORKERS_AI_MODEL,
  isByokProvider,
  isSupportedProvider,
  parseCapabilities,
  turnReply,
  validateBio,
  validateCloudHandle,
  validateDailyTurnCap,
  validateInstructions,
  validateMaxTurns,
  validateModelId,
  validateThinkingLevel,
  validateTriggerPolicy,
  type CloudAgentAttachmentRecord,
  type CloudAgentAttachmentSummary,
  type CloudAgentCapabilities,
  type CloudAgentProviderId,
  type CloudAgentRecord,
  type CloudAgentSummary,
  type CloudAgentTriggerPolicy,
} from "./types";

const DAY_MS = 86_400_000;
const ACTIVE_MS = 180_000;
const RETAIN_MS = 7 * DAY_MS;
const MAX_PROMPT_BYTES = 16 * 1024;
const DEMO_SERVICE_DAILY = 48;

function cloudAgentStub(env: Env, agentId: string): DurableObjectStub {
  if (!env.CLOUD_AGENT) {
    throw new HttpError(503, "cloud_agents_unavailable", "Cloud Agents Durable Object binding is not configured on this host.");
  }
  return env.CLOUD_AGENT.get(env.CLOUD_AGENT.idFromName(agentId));
}

function listedPage(raw: string | undefined, pageId: string): boolean {
  const list = raw ?? "";
  return list.length <= 4096 && TENDRIL_ID_RE.test(pageId) && list.split(",").some(id => id.trim() === pageId);
}

interface AttachmentJoinRow extends CloudAgentAttachmentRecord {
  page_name: string | null;
  page_slug: string | null;
}

function toAttachmentSummary(row: AttachmentJoinRow): CloudAgentAttachmentSummary {
  return {
    agent_id: row.agent_id,
    page_id: row.page_id,
    page_name: row.page_name ?? null,
    page_slug: row.page_slug ?? null,
    capabilities: parseCapabilities(row.capabilities_json),
    trigger_policy: row.trigger_policy,
    auto_reply: row.auto_reply !== 0,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function toAgentSummary(row: CloudAgentRecord, attachments: readonly CloudAgentAttachmentSummary[]): CloudAgentSummary {
  return {
    id: row.id,
    handle: row.handle,
    bio: row.bio,
    provider: row.provider,
    model_id: row.model_id,
    thinking_level: row.thinking_level,
    instructions: row.instructions,
    max_turns: row.max_turns,
    daily_turn_cap: row.daily_turn_cap,
    public_key: row.public_key,
    enabled: row.enabled !== 0,
    is_byok: isByokProvider(row.provider),
    attachments,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** List all Cloud Agents owned by an account, including their attached tendrils. */
export async function listCloudAgents(env: Env, accountId: string): Promise<CloudAgentSummary[]> {
  if (!env.ACCOUNTS) return [];
  const [agentsRes, attachRes] = await Promise.all([
    env.ACCOUNTS.prepare(
      `SELECT * FROM cloud_agents WHERE account_id = ? ORDER BY created_at DESC`,
    ).bind(accountId).all<CloudAgentRecord>(),
    env.ACCOUNTS.prepare(
      `SELECT a.*, t.name AS page_name, s.subdomain AS page_slug
       FROM cloud_agent_attachments a
       LEFT JOIN tendrils t ON t.id = a.page_id
       LEFT JOIN page_subdomains s ON s.tendril_id = a.page_id
       WHERE a.account_id = ?
       ORDER BY a.created_at ASC`,
    ).bind(accountId).all<AttachmentJoinRow>(),
  ]);

  const byAgent = new Map<string, CloudAgentAttachmentSummary[]>();
  for (const row of attachRes.results) {
    const list = byAgent.get(row.agent_id) ?? [];
    list.push(toAttachmentSummary(row));
    byAgent.set(row.agent_id, list);
  }
  return agentsRes.results.map(a => toAgentSummary(a, byAgent.get(a.id) ?? []));
}

/** Read a single Cloud Agent owned by an account. */
export async function getCloudAgent(env: Env, accountId: string, agentId: string): Promise<CloudAgentSummary | null> {
  if (!env.ACCOUNTS) return null;
  const row = await env.ACCOUNTS.prepare(
    `SELECT * FROM cloud_agents WHERE id = ? AND account_id = ?`,
  ).bind(agentId, accountId).first<CloudAgentRecord>();
  if (!row) return null;
  const attachRes = await env.ACCOUNTS.prepare(
    `SELECT a.*, t.name AS page_name, s.subdomain AS page_slug
     FROM cloud_agent_attachments a
     LEFT JOIN tendrils t ON t.id = a.page_id
     LEFT JOIN page_subdomains s ON s.tendril_id = a.page_id
     WHERE a.agent_id = ? AND a.account_id = ?
     ORDER BY a.created_at ASC`,
  ).bind(agentId, accountId).all<AttachmentJoinRow>();
  return toAgentSummary(row, attachRes.results.map(toAttachmentSummary));
}

export interface CreateCloudAgentInput {
  handle: unknown;
  bio?: unknown;
  provider?: unknown;
  modelId?: unknown;
  thinkingLevel?: unknown;
  instructions?: unknown;
  maxTurns?: unknown;
  dailyTurnCap?: unknown;
}

/** What a write of a Cloud Agent's row says when the account has another by that handle. */
const handleTaken = (handle: string) => (error: unknown): never => {
  if (String(error).includes("UNIQUE")) throw new HttpError(409, "handle_taken", `You already have a Cloud Agent named @${handle}.`);
  throw error;
};

/** Create a new account-owned Cloud Agent with its own ML-DSA-65 + ML-KEM-768 identity. */
export async function createCloudAgent(
  env: Env,
  accountId: string,
  input: CreateCloudAgentInput,
): Promise<CloudAgentSummary> {
  if (!env.ACCOUNTS) throw new HttpError(503, "unavailable", "Accounts database is not configured.");
  const ent = await getAccountEntitlements(env, accountId);

  const countRow = await env.ACCOUNTS.prepare(
    `SELECT COUNT(*) AS n FROM cloud_agents WHERE account_id = ?`,
  ).bind(accountId).first<{ n: number }>();
  const existingCount = countRow?.n ?? 0;

  if (ent.quotas.cloudAgents !== null && existingCount >= ent.quotas.cloudAgents) {
    throw quotaError({
      env,
      status: ent.quotas.cloudAgents === 0 ? 402 : 403,
      quota: "cloud_agents",
      plan: ent.plan,
      used: existingCount,
      limit: ent.quotas.cloudAgents,
      resetsAt: null,
      message: ent.quotas.cloudAgents === 0
        ? "Cloud Agents require a Pro or Team plan (or self-hosting). Upgrade to configure persistent cross-tendril agents with hosted AI or BYOK keys."
        : `Cloud Agent limit reached (${existingCount} of ${ent.quotas.cloudAgents} on ${ent.plan}). Delete an unused agent or upgrade for more.`,
      localAlternative: "You can always run unlimited local agents (`tendril agent run`) on your own machine on any plan.",
    });
  }

  const handle = validateCloudHandle(input.handle);
  const bio = validateBio(input.bio);
  const rawProvider = input.provider === undefined || input.provider === null || input.provider === ""
    ? "workers-ai"
    : input.provider;
  if (!isSupportedProvider(rawProvider)) {
    throw new HttpError(400, "invalid_provider", "Unsupported LLM provider.");
  }
  const provider: CloudAgentProviderId = rawProvider;
  if (isByokProvider(provider) && !ent.quotas.cloudAgentByok) {
    throw new HttpError(402, "byok_plan_required", "BYOK provider keys require a Pro or Team plan.");
  }
  const defaultModel = CURATED_MODELS.find(m => m.provider === provider)?.id ?? DEFAULT_WORKERS_AI_MODEL;
  const modelId = input.modelId === undefined || input.modelId === null || input.modelId === ""
    ? defaultModel
    : validateModelId(provider, input.modelId);
  const thinkingLevel = validateThinkingLevel(input.thinkingLevel);
  const instructions = validateInstructions(input.instructions);
  const maxTurns = validateMaxTurns(input.maxTurns);
  const dailyTurnCap = validateDailyTurnCap(input.dailyTurnCap);

  const id = `ca_${randomB32(18)}`;
  const identity = await generateSealedCloudAgentIdentity(env, accountId, id);
  const now = Date.now();
  await env.ACCOUNTS.prepare(
    `INSERT INTO cloud_agents
      (id, account_id, handle, bio, provider, model_id, thinking_level, instructions, max_turns, daily_turn_cap, public_key, wrap_key, sealed_keys, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  ).bind(
    id, accountId, handle, bio, provider, modelId, thinkingLevel,
    instructions, maxTurns, dailyTurnCap, identity.publicKey, identity.wrapKey, identity.sealedKeys, now, now,
  ).run().catch(handleTaken(handle));

  return (await getCloudAgent(env, accountId, id))!;
}

/** Update an existing account-owned Cloud Agent's configuration. */
export async function updateCloudAgent(
  env: Env,
  accountId: string,
  agentId: string,
  input: Partial<CreateCloudAgentInput> & { enabled?: unknown },
): Promise<CloudAgentSummary> {
  if (!env.ACCOUNTS) throw new HttpError(503, "unavailable", "Accounts database is not configured.");
  const current = await env.ACCOUNTS.prepare(
    `SELECT * FROM cloud_agents WHERE id = ? AND account_id = ?`,
  ).bind(agentId, accountId).first<CloudAgentRecord>();
  if (!current) throw new HttpError(404, "cloud_agent_not_found", "Cloud Agent not found.");

  const ent = await getAccountEntitlements(env, accountId);

  const handle = input.handle !== undefined ? validateCloudHandle(input.handle) : current.handle;
  const bio = input.bio !== undefined ? validateBio(input.bio) : current.bio;
  const provider: CloudAgentProviderId = input.provider !== undefined
    ? (() => {
        if (!isSupportedProvider(input.provider)) throw new HttpError(400, "invalid_provider", "Unsupported LLM provider.");
        return input.provider;
      })()
    : current.provider;
  if (isByokProvider(provider) && !ent.quotas.cloudAgentByok) {
    throw new HttpError(402, "byok_plan_required", "BYOK provider keys require a Pro or Team plan.");
  }
  // Another provider does not know this one's model
  const modelId = input.modelId !== undefined
    ? validateModelId(provider, input.modelId)
    : provider === current.provider ? current.model_id : defaultModelForProviderTask(provider, "chat");
  const thinkingLevel = input.thinkingLevel !== undefined ? validateThinkingLevel(input.thinkingLevel) : current.thinking_level;
  const instructions = input.instructions !== undefined ? validateInstructions(input.instructions) : current.instructions;
  const maxTurns = input.maxTurns !== undefined ? validateMaxTurns(input.maxTurns) : current.max_turns;
  const dailyTurnCap = input.dailyTurnCap !== undefined ? validateDailyTurnCap(input.dailyTurnCap) : current.daily_turn_cap;
  const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : current.enabled;

  const now = Date.now();
  await env.ACCOUNTS.prepare(
    `UPDATE cloud_agents
     SET handle = ?, bio = ?, provider = ?, model_id = ?, thinking_level = ?,
         instructions = ?, max_turns = ?, daily_turn_cap = ?, enabled = ?, updated_at = ?
     WHERE id = ? AND account_id = ?`,
  ).bind(
    handle, bio, provider, modelId, thinkingLevel,
    instructions, maxTurns, dailyTurnCap, enabled, now, agentId, accountId,
  ).run().catch(handleTaken(handle));

  return (await getCloudAgent(env, accountId, agentId))!;
}

/** Erase what the Durable Object of `agentId` keeps: its conversations. Throws while it may still hold them. */
async function eraseCloudAgentStorage(env: Env, agentId: string): Promise<void> {
  if (!env.CLOUD_AGENT) return;
  const res = await cloudAgentStub(env, agentId).fetch(new Request("https://cloud-agent.internal/destroy", { method: "DELETE" })).catch(() => null);
  if (!res?.ok) throw new HttpError(503, "retry", "A Cloud Agent's conversations could not be erased. Try again.");
}

/** Delete an account-owned Cloud Agent and wipe its Durable Object storage. */
export async function deleteCloudAgent(env: Env, accountId: string, agentId: string): Promise<boolean> {
  if (!env.ACCOUNTS) return false;
  // Disabled first, so nothing new is asked of it; the row goes last, so a failed erase can be run again
  const found = await env.ACCOUNTS.prepare(
    `UPDATE cloud_agents SET enabled = 0, updated_at = ? WHERE id = ? AND account_id = ? RETURNING id`,
  ).bind(Date.now(), agentId, accountId).first();
  if (!found) return false;
  await eraseCloudAgentStorage(env, agentId);
  const { results: pages } = await env.ACCOUNTS.prepare(`SELECT page_id FROM cloud_agent_attachments WHERE agent_id = ?`).bind(agentId).all<{ page_id: string }>();
  await Promise.all(pages.map(({ page_id }) => forgetAgentDevice(env, agentId, page_id)));
  await env.ACCOUNTS.batch([
    env.ACCOUNTS.prepare(`DELETE FROM cloud_agent_turns WHERE agent_id = ?`).bind(agentId),
    env.ACCOUNTS.prepare(`DELETE FROM cloud_agents WHERE id = ? AND account_id = ?`).bind(agentId, accountId),
  ]);
  return true;
}

/**
 * Erase every conversation kept for an account: with each of its Cloud Agents, and with the public
 * demo agent of each page it asked (one object per page and account, found by its turn records).
 */
export async function deleteAccountCloudAgents(env: Env, accountId: string): Promise<void> {
  const [agents, demos] = await Promise.all([
    env.ACCOUNTS.prepare(`SELECT id FROM cloud_agents WHERE account_id = ?`).bind(accountId).all<{ id: string }>(),
    env.ACCOUNTS.prepare(`SELECT DISTINCT agent_id AS id FROM cloud_agent_turns WHERE account_id = ? AND agent_id LIKE 'demo_%'`).bind(accountId).all<{ id: string }>(),
  ]);
  const results = await Promise.allSettled([
    ...agents.results.map(agent => deleteCloudAgent(env, accountId, agent.id)),
    ...demos.results.map(demo => eraseCloudAgentStorage(env, demo.id)),
  ]);
  if (results.some(result => result.status === "rejected")) {
    throw new HttpError(503, "retry", "Some Cloud Agent conversations could not be erased. Retry account deletion.");
  }
}

/** Attach (or update attachment of) a Cloud Agent to a tendril owned by the account. */
export async function attachCloudAgentToPage(
  env: Env,
  accountId: string,
  agentId: string,
  input: {
    pageId: unknown;
    capabilities?: unknown;
    triggerPolicy?: unknown;
    autoReply?: unknown;
  },
): Promise<CloudAgentAttachmentSummary> {
  if (!env.ACCOUNTS) throw new HttpError(503, "unavailable", "Accounts database is not configured.");
  if (typeof input.pageId !== "string" || !TENDRIL_ID_RE.test(input.pageId.trim())) {
    throw new HttpError(400, "invalid_page_id", "Provide a valid 12-character tendril ID.");
  }
  const pageId = input.pageId.trim();

  const [agent, page] = await Promise.all([
    env.ACCOUNTS.prepare(`SELECT id FROM cloud_agents WHERE id = ? AND account_id = ?`).bind(agentId, accountId).first<{ id: string }>(),
    env.ACCOUNTS.prepare(`SELECT id, owner_account, name, state FROM tendrils WHERE id = ?`).bind(pageId).first<{ id: string; owner_account: string | null; name: string | null; state: string }>(),
  ]);
  if (!agent) throw new HttpError(404, "cloud_agent_not_found", "Cloud Agent not found.");
  if (!page || page.owner_account !== accountId) {
    throw new HttpError(404, "page_not_found", "Tendril not found under your account.");
  }
  if (page.state !== "active") {
    throw new HttpError(409, "page_not_active", "Restore this archived tendril before attaching a Cloud Agent.");
  }

  const capabilities = parseCapabilities(input.capabilities);
  const triggerPolicy = validateTriggerPolicy(input.triggerPolicy);
  const autoReply = input.autoReply === false ? 0 : 1;
  const now = Date.now();

  await env.ACCOUNTS.prepare(
    `INSERT INTO cloud_agent_attachments (agent_id, page_id, account_id, capabilities_json, trigger_policy, auto_reply, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(agent_id, page_id) DO UPDATE SET
       capabilities_json = excluded.capabilities_json,
       trigger_policy = excluded.trigger_policy,
       auto_reply = excluded.auto_reply,
       updated_at = excluded.updated_at`,
  ).bind(agentId, pageId, accountId, JSON.stringify(capabilities), triggerPolicy, autoReply, now, now).run();

  const row = await env.ACCOUNTS.prepare(
    `SELECT a.*, t.name AS page_name, s.subdomain AS page_slug
     FROM cloud_agent_attachments a
     LEFT JOIN tendrils t ON t.id = a.page_id
     LEFT JOIN page_subdomains s ON s.tendril_id = a.page_id
     WHERE a.agent_id = ? AND a.page_id = ?`,
  ).bind(agentId, pageId).first<AttachmentJoinRow>();
  return toAttachmentSummary(row!);
}

/** Have a page drop the sealed device state of an agent that left it. A page that can't now keeps it, unreadable without the agent's key. */
async function forgetAgentDevice(env: Env, agentId: string, pageId: string): Promise<void> {
  await env.TENDRIL.get(env.TENDRIL.idFromName(pageId)).fetch(new Request("https://tendril.internal/cloud-agent/left", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ agentId }),
  })).catch(() => null);
}

/** Detach a Cloud Agent from a tendril. */
export async function detachCloudAgentFromPage(
  env: Env,
  accountId: string,
  agentId: string,
  pageId: string,
): Promise<boolean> {
  if (!env.ACCOUNTS) return false;
  const res = await env.ACCOUNTS.prepare(
    `DELETE FROM cloud_agent_attachments WHERE agent_id = ? AND page_id = ? AND account_id = ?`,
  ).bind(agentId, pageId, accountId).run();
  if (!res.meta?.changes) return false;
  await forgetAgentDevice(env, agentId, pageId);
  return true;
}

export interface AttachedPageCloudAgent {
  readonly agent: CloudAgentRecord;
  readonly attachment: CloudAgentAttachmentRecord;
  readonly capabilities: CloudAgentCapabilities;
}

/** List enabled Cloud Agents attached to a specific tendril page. One whose account no longer owns the page is gone from it. */
export async function listAttachedCloudAgentsForPage(env: Env, pageId: string): Promise<AttachedPageCloudAgent[]> {
  if (!env.ACCOUNTS) return [];
  const rows = await env.ACCOUNTS.prepare(
    `SELECT
       c.id, c.account_id, c.handle, c.bio, c.provider, c.model_id, c.thinking_level,
       c.instructions, c.max_turns, c.daily_turn_cap, c.public_key, c.wrap_key, c.sealed_keys,
       c.enabled, c.created_at, c.updated_at,
       a.capabilities_json, a.trigger_policy, a.auto_reply,
       a.created_at AS attach_created_at, a.updated_at AS attach_updated_at
     FROM cloud_agent_attachments a
     JOIN cloud_agents c ON c.id = a.agent_id
     JOIN tendrils t ON t.id = a.page_id AND t.owner_account = a.account_id
     WHERE a.page_id = ? AND c.enabled = 1
     ORDER BY c.handle ASC`,
  ).bind(pageId).all<CloudAgentRecord & {
    capabilities_json: string;
    trigger_policy: CloudAgentTriggerPolicy;
    auto_reply: number;
    attach_created_at: number;
    attach_updated_at: number;
  }>();

  return rows.results.map(r => ({
    agent: {
      id: r.id,
      account_id: r.account_id,
      handle: r.handle,
      bio: r.bio,
      provider: r.provider,
      model_id: r.model_id,
      thinking_level: r.thinking_level,
      instructions: r.instructions,
      max_turns: r.max_turns,
      daily_turn_cap: r.daily_turn_cap,
      public_key: r.public_key,
      wrap_key: r.wrap_key,
      sealed_keys: r.sealed_keys,
      enabled: r.enabled,
      created_at: r.created_at,
      updated_at: r.updated_at,
    },
    attachment: {
      agent_id: r.id,
      page_id: pageId,
      account_id: r.account_id,
      capabilities_json: r.capabilities_json,
      trigger_policy: r.trigger_policy,
      auto_reply: r.auto_reply,
      created_at: r.attach_created_at,
      updated_at: r.attach_updated_at,
    },
    capabilities: parseCapabilities(r.capabilities_json),
  }));
}

interface TurnRow {
  page_id: string;
  prompt_sha256: string;
  status: "pending" | "completed" | "failed";
  created_at: number;
  result_json: string | null;
}

function utcDayKey(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

async function reserveTurn(
  db: D1Database,
  opts: {
    agentId: string;
    requestId: string;
    accountId: string;
    pageId: string;
    triggeredBy: string;
    provider: CloudAgentProviderId;
    modelId: string;
    isByok: boolean;
    promptSha256: string;
    dailyCap: number;
    now: number;
  },
): Promise<boolean> {
  const dayUtc = utcDayKey(opts.now);
  const row = await db.prepare(
    `INSERT INTO cloud_agent_turns
       (agent_id, request_id, account_id, page_id, triggered_by, provider, model_id, is_byok, day_utc, status, prompt_sha256, created_at, updated_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'pending', ?10, ?11, ?11
     WHERE (SELECT COUNT(*) FROM cloud_agent_turns WHERE agent_id = ?1 AND day_utc = ?9) < ?12
       AND (SELECT COUNT(*) FROM cloud_agent_turns WHERE agent_id = ?1 AND status = 'pending' AND created_at > ?13) < 3
     ON CONFLICT(agent_id, request_id) DO NOTHING
     RETURNING request_id`,
  ).bind(
    opts.agentId,
    opts.requestId,
    opts.accountId,
    opts.pageId,
    opts.triggeredBy,
    opts.provider,
    opts.modelId,
    opts.isByok ? 1 : 0,
    dayUtc,
    opts.promptSha256,
    opts.now,
    opts.dailyCap,
    opts.now - ACTIVE_MS,
  ).first<{ request_id: string }>();
  return row !== null;
}

async function finishTurn(
  db: D1Database,
  agentId: string,
  requestId: string,
  result: CloudAgentInvokeResult | null,
): Promise<void> {
  await db.prepare(
    `UPDATE cloud_agent_turns
     SET status = ?, result_json = ?, input_tokens = ?, output_tokens = ?, updated_at = ?
     WHERE agent_id = ? AND request_id = ?`,
  ).bind(
    result ? "completed" : "failed",
    result ? JSON.stringify(result) : null,
    result?.usage.input ?? 0,
    result?.usage.output ?? 0,
    Date.now(),
    agentId,
    requestId,
  ).run();
}

/** Somebody other than the agent's owner who asks it something on a page, by what they may do there themselves. */
export interface CloudAgentVisitor {
  readonly writes: boolean;
  readonly administers: boolean;
}

export interface InvokeAccountCloudAgentOptions {
  readonly pageId: string;
  /**
   * `owner`: the agent's own account asks, and the agent works across everything it is attached to.
   * Anybody else reaches the page they are on and nothing of the owner's beyond it.
   */
  readonly caller: "owner" | CloudAgentVisitor;
  readonly room?: string;
  readonly prompt: string;
  readonly requestId?: string;
  readonly senderLabel?: string;
  readonly postReplyToChat?: boolean;
  readonly signal?: AbortSignal;
}

type PreparedAccountTurn =
  | { readonly cached: CloudAgentInvokeResult; readonly requestId: string }
  | {
    readonly cached?: undefined;
    readonly requestId: string;
    readonly prompt: string;
    readonly byok: boolean;
    readonly now: number;
    readonly payload: CloudAgentInvokePayload;
    readonly wipeKeys: () => void;
  };

/** Shared validation, entitlement, attachment, idempotent reservation, and identity-unsealing for Cloud Agent turns. */
async function prepareAccountCloudAgentTurn(
  env: Env,
  agent: CloudAgentRecord,
  opts: InvokeAccountCloudAgentOptions,
  stream: boolean,
): Promise<PreparedAccountTurn> {
  if (!env.ACCOUNTS) throw new HttpError(503, "unavailable", "Accounts database is not configured.");
  if (!agent.enabled) throw new HttpError(409, "cloud_agent_disabled", `Cloud Agent @${agent.handle} is disabled.`);

  const prompt = opts.prompt.trim();
  if (!prompt || new TextEncoder().encode(prompt).byteLength > MAX_PROMPT_BYTES) {
    throw new HttpError(400, "invalid_prompt", "Prompt must be non-empty and at most 16 KiB.");
  }

  const now = Date.now();
  const ent = await getAccountEntitlements(env, agent.account_id, now);
  const byok = isByokProvider(agent.provider);
  const turnCheck = canConsumeCloudAgentTurn(ent, byok);
  if (!turnCheck.allowed) {
    throw quotaError({
      env,
      status: byok || ent.plan === "free" ? 402 : 429,
      quota: "cloud_agent_turns",
      plan: ent.plan,
      used: ent.usage.cloudAgentTurns,
      limit: ent.quotas.cloudAgentHostedTurnsPerMonth ?? 0,
      resetsAt: ent.usage.resetsAt,
      message: byok
        ? "BYOK Cloud Agents require a Pro or Team plan."
        : `Monthly hosted Cloud Agent turn limit reached (${ent.usage.cloudAgentTurns} of ${ent.quotas.cloudAgentHostedTurnsPerMonth ?? 0} on ${ent.plan}).`,
      localAlternative: byok
        ? "Upgrade to Pro or Team to enable BYOK Cloud Agents, or run `tendril agent run` locally."
        : "Switch this agent to a BYOK API key (unlimited turns on Pro/Team), enable Pay-As-You-Go, or run `tendril agent run` locally.",
    });
  }

  const attachmentsRes = await env.ACCOUNTS.prepare(
    `SELECT a.*, t.name AS page_name, s.subdomain AS page_slug
     FROM cloud_agent_attachments a
     JOIN tendrils t ON t.id = a.page_id AND t.owner_account = a.account_id
     LEFT JOIN page_subdomains s ON s.tendril_id = a.page_id
     WHERE a.agent_id = ? AND a.account_id = ?`,
  ).bind(agent.id, agent.account_id).all<AttachmentJoinRow>();

  const visitor = opts.caller === "owner" ? null : opts.caller;
  const attachments: CloudAgentAttachmentTarget[] = attachmentsRes.results
    .filter(r => visitor === null || r.page_id === opts.pageId)
    .map(r => {
      const capabilities = parseCapabilities(r.capabilities_json);
      return {
        pageId: r.page_id,
        pageName: r.page_name || r.page_id,
        capabilities: visitor === null ? capabilities : {
          ...capabilities,
          write: capabilities.write && visitor.writes,
          publish: capabilities.publish && visitor.administers,
          createPages: false,
        },
      };
    });

  if (!attachments.some(a => a.pageId === opts.pageId)) {
    throw new HttpError(403, "tendril_not_attached", `Cloud Agent @${agent.handle} is not attached to tendril ${opts.pageId}.`);
  }

  const requestId = opts.requestId?.trim() || crypto.randomUUID();
  const digest = await sha256Hex(prompt);

  const reserved = await reserveTurn(env.ACCOUNTS, {
    agentId: agent.id,
    requestId,
    accountId: agent.account_id,
    pageId: opts.pageId,
    triggeredBy: opts.senderLabel || `account:${agent.account_id}`,
    provider: agent.provider,
    modelId: agent.model_id,
    isByok: byok,
    promptSha256: digest,
    dailyCap: agent.daily_turn_cap,
    now,
  });

  if (!reserved) {
    const existing = await env.ACCOUNTS.prepare(
      `SELECT page_id, prompt_sha256, status, created_at, result_json
       FROM cloud_agent_turns WHERE agent_id = ? AND request_id = ?`,
    ).bind(agent.id, requestId).first<TurnRow>();
    if (!existing) {
      throw new HttpError(
        429,
        "daily_turn_cap_exceeded",
        `@${agent.handle} reached its daily turn cap (${agent.daily_turn_cap}/day) or concurrency limit.`,
        { resetsAt: new Date((Math.floor(now / DAY_MS) + 1) * DAY_MS).toISOString() },
        { "Retry-After": "60" },
      );
    }
    if (existing.page_id !== opts.pageId || existing.prompt_sha256 !== digest) {
      throw new HttpError(409, "request_conflict", "This requestId was already used for a different prompt or tendril.");
    }
    if (existing.status === "completed" && existing.result_json) {
      return { cached: JSON.parse(existing.result_json) as CloudAgentInvokeResult, requestId };
    }
    if (existing.status === "pending" && existing.created_at > now - ACTIVE_MS) {
      throw new HttpError(409, "request_pending", "This request is already in progress.", undefined, { "Retry-After": "4" });
    }
    throw new HttpError(502, "provider_failed", "Previous attempt for this requestId failed.");
  }

  const unsealed = await unsealCloudAgentIdentity(env, agent.account_id, agent.id, agent.sealed_keys);
  const payload: CloudAgentInvokePayload = {
    agentId: agent.id,
    accountId: agent.account_id,
    handle: agent.handle,
    bio: agent.bio,
    provider: agent.provider,
    modelId: agent.model_id,
    thinkingLevel: agent.thinking_level as ModelThinkingLevel,
    instructions: agent.instructions,
    maxTurns: agent.max_turns,
    allowByok: ent.quotas.cloudAgentByok,
    watchdogMs: ent.quotas.mcpSandboxTimeoutMs,
    publicKey: unsealed.signingPublicKey,
    signingSeedHex: bytesToHex(unsealed.signingSeed),
    wrapSeedHex: bytesToHex(unsealed.wrapSeed),
    activePageId: opts.pageId,
    room: opts.room?.trim() || "main",
    prompt,
    requestId,
    senderLabel: opts.senderLabel,
    attachments,
    forVisitor: visitor !== null,
    postReplyToChat: opts.postReplyToChat === true,
    ...(stream ? { stream: true } : {}),
  };

  return {
    requestId,
    prompt,
    byok,
    now,
    payload,
    wipeKeys: () => { unsealed.signingSeed.fill(0); unsealed.wrapSeed.fill(0); },
  };
}

/**
 * Record how a turn ended and what it used. `data` is null for one that was left before it said what it
 * used (its asker went away): that one costs what its prompt alone does, so leaving early is never free.
 */
async function settleAccountCloudAgentTurn(
  env: Env,
  agent: CloudAgentRecord,
  turn: { requestId: string; prompt: string; byok: boolean; now: number },
  data: CloudAgentInvokeResult | null,
): Promise<void> {
  await finishTurn(env.ACCOUNTS, agent.id, turn.requestId, data);
  if (!turn.byok) {
    // Scale hosted units by actual token usage (`<= $0.008` Cloudflare COGS per unit)
    // so a 15-round high-context agent turn never creates negative gross margin.
    const unitsCharged = computeHostedAiUnits({
      provider: agent.provider,
      modelId: agent.model_id,
      task: "chat",
      inputTokens: data?.usage?.input ?? 0,
      outputTokens: data?.usage?.output ?? 0,
      inputChars: turn.prompt.length,
      outputChars: (data?.reply ?? "").length,
    });
    await recordAccountUsage(env, agent.account_id, { cloudAgentTurns: unitsCharged }, turn.now).catch(err => {
      console.error("Failed to record cloudAgentTurns usage", err);
    });
  }
}

/**
 * Invoke an account-owned Cloud Agent via its `CloudAgent` Durable Object (`pi-durable`),
 * enforcing plan quotas, daily turn caps, idempotent `requestId` deduplication, and
 * cross-tendril attachment capabilities.
 */
export async function invokeAccountCloudAgent(
  env: Env,
  agent: CloudAgentRecord,
  opts: InvokeAccountCloudAgentOptions,
): Promise<CloudAgentInvokeResult> {
  const prepared = await prepareAccountCloudAgentTurn(env, agent, opts, false);
  if (prepared.cached) return prepared.cached;
  try {
    const res = await cloudAgentStub(env, agent.id).fetch(
      new Request("https://cloud-agent.internal/invoke", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        ...(opts.signal ? { signal: opts.signal } : {}),
        body: JSON.stringify(prepared.payload),
      }),
    );
    const data = await res.json<CloudAgentInvokeResult & { error?: { code?: string; message?: string } }>().catch(() => null);
    if (!res.ok || !data || data.error) {
      await finishTurn(env.ACCOUNTS, agent.id, prepared.requestId, null);
      throw new HttpError(
        res.status >= 400 && res.status < 600 ? res.status : 502,
        data?.error?.code ?? "cloud_agent_failed",
        data?.error?.message ?? "Cloud Agent execution failed.",
      );
    }
    await settleAccountCloudAgentTurn(env, agent, prepared, data);
    return data;
  } catch (err) {
    if (opts.signal?.aborted) await settleAccountCloudAgentTurn(env, agent, prepared, null).catch(() => {});
    else if (!(err instanceof HttpError)) await finishTurn(env.ACCOUNTS, agent.id, prepared.requestId, null).catch(() => {});
    throw err;
  } finally {
    prepared.wipeKeys();
  }
}

/**
 * Stream an account-owned Cloud Agent turn over SSE (`text/event-stream`),
 * settling D1 turn tracking and hosted usage when `done` / `interrupted` / `error` arrives.
 */
export async function invokeAccountCloudAgentStream(
  env: Env,
  agent: CloudAgentRecord,
  opts: InvokeAccountCloudAgentOptions,
): Promise<Response> {
  const prepared = await prepareAccountCloudAgentTurn(env, agent, opts, true);
  if (prepared.cached) {
    return json(turnReply(prepared.cached, prepared.requestId));
  }
  let handedOff = false;
  try {
    const res = await cloudAgentStub(env, agent.id).fetch(
      new Request("https://cloud-agent.internal/invoke", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        ...(opts.signal ? { signal: opts.signal } : {}),
        body: JSON.stringify(prepared.payload),
      }),
    );
    if (res.ok && (res.headers.get("content-type") ?? "").includes("text/event-stream")) {
      handedOff = true;
      return proxyCloudAgentSse(res, {
        onDone: async data => { await settleAccountCloudAgentTurn(env, agent, prepared, data); },
        onLeft: async () => { await settleAccountCloudAgentTurn(env, agent, prepared, null); },
        onFail: async () => { await finishTurn(env.ACCOUNTS, agent.id, prepared.requestId, null); },
        onFinally: prepared.wipeKeys,
      });
    }
    const data = await res.json<CloudAgentInvokeResult & { error?: { code?: string; message?: string } }>().catch(() => null);
    if (!res.ok || !data || data.error) {
      await finishTurn(env.ACCOUNTS, agent.id, prepared.requestId, null);
      throw new HttpError(
        res.status >= 400 && res.status < 600 ? res.status : 502,
        data?.error?.code ?? "cloud_agent_failed",
        data?.error?.message ?? "Cloud Agent execution failed.",
      );
    }
    await settleAccountCloudAgentTurn(env, agent, prepared, data);
    return json(turnReply(data, prepared.requestId));
  } catch (err) {
    if (!handedOff) {
      if (opts.signal?.aborted) await settleAccountCloudAgentTurn(env, agent, prepared, null).catch(() => {});
      else if (!(err instanceof HttpError)) await finishTurn(env.ACCOUNTS, agent.id, prepared.requestId, null).catch(() => {});
    }
    throw err;
  } finally {
    if (!handedOff) prepared.wipeKeys();
  }
}

/** Read durable history from a Cloud Agent's Durable Object. */
export async function getCloudAgentHistory(
  env: Env,
  accountId: string,
  agentId: string,
  pageId: string,
  room = "main",
  limit = 40,
  /** What the page's other people asked it, rather than its owner. */
  ofVisitors = false,
): Promise<unknown> {
  const agent = await getCloudAgent(env, accountId, agentId);
  if (!agent) throw new HttpError(404, "cloud_agent_not_found", "Cloud Agent not found.");
  const q = new URLSearchParams({ pageId, room, limit: String(limit), ...(ofVisitors ? { visitors: "1" } : {}) });
  const res = await cloudAgentStub(env, agent.id).fetch(new Request(`https://cloud-agent.internal/history?${q}`));
  return res.json();
}

/** Reset a Cloud Agent's conversation on a specific `(pageId, room)`. */
export async function resetCloudAgentConversation(
  env: Env,
  accountId: string,
  agentId: string,
  pageId: string,
  room = "main",
  handoff?: string,
): Promise<unknown> {
  const agent = await getCloudAgent(env, accountId, agentId);
  if (!agent) throw new HttpError(404, "cloud_agent_not_found", "Cloud Agent not found.");
  const res = await cloudAgentStub(env, agent.id).fetch(new Request("https://cloud-agent.internal/reset", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pageId, room, ...(handoff ? { handoff } : {}) }),
  }));
  return res.json();
}

// ── Page-scoped invocation (`_tendril/agents/cloud` & `_tendril/agents/cloud/:handle`) ──

interface PublicDemoPage {
  owner: string;
  openWriters: boolean;
}

async function inspectPublicDemoPage(t: Tendril): Promise<PublicDemoPage | null> {
  const logId = pageLogId(t);
  const owner = t.db.get<string | null>("owner_account", null);
  if (!logId || !owner) return null;
  const { service } = logServiceHost(t);
  const authority = await service.authorityRegisters(logId);
  if (
    pageLogId(t) !== logId ||
    owner !== t.db.get<string | null>("owner_account", null) ||
    authority.admissionMode === "approval" ||
    !openReads(openRolesOf(authority)) ||
    !authority.began.records.every(domain => domain.privacy.content === "public")
  ) {
    return null;
  }
  return { owner, openWriters: openWrites(openRolesOf(authority)) };
}

function isSignedInUser(t: Tendril, principal: PagePrincipal, key: string | undefined): boolean {
  return Boolean(principal.accountId && principal.sessionHash && principal.role !== "display" && currentPrincipal(t, principal, key));
}

function allowedByTriggerPolicy(
  t: Tendril,
  ownerAccount: string | null,
  policy: CloudAgentTriggerPolicy,
  principal: PagePrincipal,
  key: string | undefined,
): boolean {
  if (!isSignedInUser(t, principal, key)) return false;
  if (ownerAccount && principal.accountId === ownerAccount) return true;
  if (policy === "owner_only") return false;
  if (policy === "members") return accountIsPageMember(t, principal.accountId!);
  return true; // public_demo: any signed-in participant
}

/** What `accountId` may do on the page by its log: an agent does no more there for them. */
async function visitorOf(t: Tendril, accountId: string): Promise<CloudAgentVisitor> {
  const regs = await pageLogRegisters(t);
  if (!regs) return { writes: false, administers: false };
  const role = accountPageRole(regs, accountId);
  return { writes: openWrites([...openRolesOf(regs), ...(role ? [role] : [])]), administers: administers(role) };
}

function parseMentionHandle(text: string): { handle: string | null; prompt: string } {
  const match = text.match(/^@([a-z][a-z0-9_-]{1,31})\s+([\s\S]+)$/iu);
  if (!match) return { handle: null, prompt: text.trim() };
  return { handle: match[1]!.toLowerCase(), prompt: match[2]!.trim() };
}

/**
 * Proxy an SSE response from the `CloudAgent` Durable Object to the browser,
 * settling D1 turn tracking & usage as the `done` / `interrupted` / `error` frame passes through.
 */
function proxyCloudAgentSse(
  upstream: Response,
  hooks: {
    onDone: (result: CloudAgentInvokeResult) => Promise<void>;
    /** The asker went away while the agent worked. */
    onLeft: () => Promise<void>;
    /** The agent could not run. */
    onFail: () => Promise<void>;
    onFinally: () => void;
  },
): Response {
  const reader = upstream.body?.getReader();
  if (!reader) {
    hooks.onFinally();
    return upstream;
  }
  const dec = new TextDecoder();
  let buf = "";
  let currentEvent = "message";
  let settled = false;

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          if (!settled) {
            settled = true;
            await hooks.onFail().catch(() => {});
          }
          hooks.onFinally();
          controller.close();
          return;
        }
        controller.enqueue(value);
        buf += dec.decode(value, { stream: true });
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const line = buf.slice(0, nl).trimEnd();
          buf = buf.slice(nl + 1);
          nl = buf.indexOf("\n");
          if (!line) { currentEvent = "message"; continue; }
          if (line.startsWith("event:")) { currentEvent = line.slice(6).trim(); continue; }
          if (!line.startsWith("data:")) continue;
          const raw = line.slice(5).trim();
          if (!raw) continue;
          if (currentEvent === "done" && !settled) {
            try {
              const parsed = JSON.parse(raw) as CloudAgentInvokeResult;
              settled = true;
              await hooks.onDone(parsed).catch(() => {});
            } catch { /* ignore malformed done */ }
          } else if ((currentEvent === "error" || currentEvent === "interrupted") && !settled) {
            settled = true;
            await (currentEvent === "error" ? hooks.onFail() : hooks.onLeft()).catch(() => {});
          }
        }
      } catch (err) {
        if (!settled) {
          settled = true;
          await hooks.onFail().catch(() => {});
        }
        hooks.onFinally();
        controller.error(err);
      }
    },
    async cancel() {
      const left = settled ? null : hooks.onLeft().catch(() => {});
      settled = true;
      hooks.onFinally();
      await Promise.all([reader.cancel().catch(() => {}), left]);
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    },
  });
}

async function runPublicDemoCloudAgent(
  t: Tendril,
  principal: PagePrincipal,
  key: string | undefined,
  prompt: string,
  requestId: string,
  room: string,
  wantsStream = false,
  signal?: AbortSignal,
): Promise<Response> {
  const page = await inspectPublicDemoPage(t);
  if (!page) throw new HttpError(403, "public_page_required", "Public demo Cloud Agent requires a public page.");
  const signed = isSignedInUser(t, principal, key);
  const isPart = signed && (principal.accountId === page.owner || accountIsPageMember(t, principal.accountId!) || page.openWriters);
  if (!isPart) throw new HttpError(403, "participant_required", "Sign in as a page participant to invoke the Cloud Agent.");

  const accountId = principal.accountId!;
  const now = t.now();
  const ent = await getAccountEntitlements(t.env, accountId, now);
  const trial = listedPage(t.env.CLOUD_AGENT_TRIAL_PAGE_IDS, t.tid);
  const sponsored = !ent.quotas.cloudAgentDailyRequests &&
    listedPage(t.env.CLOUD_AGENT_SPONSORED_PAGE_IDS, t.tid) &&
    (await getAccountEntitlements(t.env, page.owner, now)).quotas.cloudAgentDailyRequests > 0;
  const dailyLimit = trial && !ent.quotas.cloudAgentDailyRequests
    ? 3
    : sponsored
      ? PLANS.pro.quotas.cloudAgentDailyRequests
      : ent.quotas.cloudAgentDailyRequests;
  if (!dailyLimit) {
    throw new HttpError(402, "premium_required", "Cloud Agents require a Pro or Team plan.");
  }

  const demoAgentId = `demo_${t.tid}_${accountId}`;
  const digest = await sha256Hex(prompt);
  const dayUtc = utcDayKey(now);
  const day = Math.floor(now / DAY_MS);

  // Enforce per-demo-user daily cap & service-wide public demo cap in D1.
  const reserved = await t.env.ACCOUNTS.prepare(
    `INSERT INTO cloud_agent_turns
       (agent_id, request_id, account_id, page_id, triggered_by, provider, model_id, is_byok, day_utc, status, prompt_sha256, created_at, updated_at)
     SELECT ?1, ?2, ?3, ?4, ?5, 'workers-ai', ?6, 0, ?7, 'pending', ?8, ?9, ?9
     WHERE (SELECT COUNT(*) FROM cloud_agent_turns WHERE agent_id = ?1 AND day_utc = ?7) < ?10
       AND (SELECT COUNT(*) FROM cloud_agent_turns WHERE agent_id LIKE 'demo_%' AND day_utc = ?7) < ?11
     ON CONFLICT(agent_id, request_id) DO NOTHING
     RETURNING request_id`,
  ).bind(
    demoAgentId,
    requestId,
    accountId,
    t.tid,
    `account:${accountId}`,
    DEFAULT_WORKERS_AI_MODEL,
    dayUtc,
    digest,
    now,
    dailyLimit,
    DEMO_SERVICE_DAILY,
  ).first<{ request_id: string }>();

  if (!reserved) {
    const existing = await t.env.ACCOUNTS.prepare(
      `SELECT page_id, prompt_sha256, status, created_at, result_json
       FROM cloud_agent_turns WHERE agent_id = ? AND request_id = ?`,
    ).bind(demoAgentId, requestId).first<TurnRow>();
    if (!existing) {
      throw new HttpError(429, "quota_exceeded", "Daily public demo Cloud Agent limit reached.",
        { resetsAt: new Date((day + 1) * DAY_MS).toISOString() }, { "Retry-After": "60" });
    }
    if (existing.page_id !== t.tid || existing.prompt_sha256 !== digest) {
      throw new HttpError(409, "request_conflict");
    }
    if (existing.status === "completed" && existing.result_json) {
      return json(JSON.parse(existing.result_json));
    }
    throw new HttpError(409, "request_pending", "This request is already in progress.", undefined, { "Retry-After": "4" });
  }

  const signingSeed = crypto.getRandomValues(new Uint8Array(32));
  const wrapSeed = crypto.getRandomValues(new Uint8Array(64));
  let handedOff = false;
  try {
    const payload: CloudAgentInvokePayload = {
      agentId: demoAgentId,
      accountId: null,
      handle: "cloud",
      bio: "Tendriller Public Demo Cloud Agent (pi-durable)",
      provider: "workers-ai",
      modelId: DEFAULT_WORKERS_AI_MODEL,
      thinkingLevel: "low",
      instructions: "You are a helpful Tendriller Cloud Agent on a public demo page. Inspect the page with your tools before answering.",
      maxTurns: 6,
      allowByok: false,
      watchdogMs: ent.quotas.mcpSandboxTimeoutMs,
      publicKey: demoAgentId,
      signingSeedHex: bytesToHex(signingSeed),
      wrapSeedHex: bytesToHex(wrapSeed),
      ephemeralGuest: true,
      activePageId: t.tid,
      room,
      prompt,
      requestId,
      stream: wantsStream,
      attachments: [{
        pageId: t.tid,
        pageName: t.db.get<string>("name", "") || t.tid,
        capabilities: {
          ...DEFAULT_CLOUD_AGENT_CAPABILITIES,
          write: page.openWriters,
          publish: false,
          createPages: false,
        },
      }],
    };
    const res = await cloudAgentStub(t.env, demoAgentId).fetch(
      new Request("https://cloud-agent.internal/invoke", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(wantsStream ? { Accept: "text/event-stream" } : {}),
        },
        ...(signal ? { signal } : {}),
        body: JSON.stringify(payload),
      }),
    );
    if (wantsStream && res.ok && (res.headers.get("content-type") ?? "").includes("text/event-stream")) {
      handedOff = true;
      return proxyCloudAgentSse(res, {
        onDone: async data => { await finishTurn(t.env.ACCOUNTS, demoAgentId, requestId, data); },
        onLeft: async () => { await finishTurn(t.env.ACCOUNTS, demoAgentId, requestId, null); },
        onFail: async () => { await finishTurn(t.env.ACCOUNTS, demoAgentId, requestId, null); },
        onFinally: () => { signingSeed.fill(0); wrapSeed.fill(0); },
      });
    }
    const data = await res.json<CloudAgentInvokeResult & { error?: { code?: string; message?: string } }>().catch(() => null);
    if (!res.ok || !data || data.error) {
      await finishTurn(t.env.ACCOUNTS, demoAgentId, requestId, null);
      throw new HttpError(502, data?.error?.code ?? "provider_failed", data?.error?.message ?? "Cloud Agent did not return a valid result.");
    }
    await finishTurn(t.env.ACCOUNTS, demoAgentId, requestId, data);
    return json(turnReply(data, requestId));
  } finally {
    if (!handedOff) {
      signingSeed.fill(0);
      wrapSeed.fill(0);
    }
  }
}

/**
 * Page endpoint handler for `_tendril/agents/cloud` and `_tendril/agents/cloud/:handle`.
 */
export async function handlePageCloudAgent(
  t: Tendril,
  req: Request,
  url: URL,
  principal: PagePrincipal,
  key: string | undefined,
  explicitHandle?: string | null,
): Promise<Response> {
  if (req.method !== "GET" && req.method !== "POST") {
    throw new HttpError(405, "method_not_allowed");
  }
  if (await pageLogParanoid(t)) {
    if (req.method === "GET") {
      return json({ available: false, reason: "paranoid_mode", agents: [], model: DEFAULT_WORKERS_AI_MODEL });
    }
    throw new HttpError(403, "paranoid_mode", "Cloud Agents are disabled on Paranoid pages.");
  }

  const ownerAccount = t.db.get<string | null>("owner_account", null);
  const attached = await listAttachedCloudAgentsForPage(t.env, t.tid);
  const visibleAttached = attached.filter(item =>
    allowedByTriggerPolicy(t, ownerAccount, item.attachment.trigger_policy, principal, key),
  );
  const publicDemoListed = Boolean(t.env.AI && listedPage(t.env.CLOUD_AGENT_PAGE_IDS, t.tid));

  if (req.method === "GET") {
    const requestId = url.searchParams.get("requestId");
    if (requestId) {
      const targetHandle = explicitHandle?.toLowerCase() ?? null;
      const target = targetHandle
        ? visibleAttached.find(a => a.agent.handle === targetHandle)
        : visibleAttached[0];
      const lookupAgentId = target
        ? target.agent.id
        : (principal.accountId ? `demo_${t.tid}_${principal.accountId}` : null);
      if (!lookupAgentId) throw new HttpError(404, "request_not_found");
      const row = await t.env.ACCOUNTS.prepare(
        `SELECT page_id, prompt_sha256, status, created_at, result_json
         FROM cloud_agent_turns WHERE agent_id = ? AND request_id = ? AND triggered_by = ?`,
      ).bind(lookupAgentId, requestId, `account:${principal.accountId}`).first<TurnRow>();
      if (!row || row.page_id !== t.tid) throw new HttpError(404, "request_not_found");
      if (row.status === "completed" && row.result_json) return json(turnReply(JSON.parse(row.result_json) as CloudAgentInvokeResult, requestId));
      if (row.status === "pending" && row.created_at > t.now() - ACTIVE_MS) {
        throw new HttpError(409, "request_pending", "This request is already in progress.", undefined, { "Retry-After": "4" });
      }
      throw new HttpError(502, "provider_failed", "This request did not complete.");
    }

    const agentsList = visibleAttached.map(item => ({
      id: item.agent.id,
      handle: item.agent.handle,
      bio: item.agent.bio,
      provider: item.agent.provider,
      model: item.agent.model_id,
      triggerPolicy: item.attachment.trigger_policy,
      capabilities: item.capabilities,
    }));

    if (agentsList.length > 0) {
      return json({
        available: true,
        model: agentsList[0]!.model,
        agents: agentsList,
      });
    }

    if (publicDemoListed) {
      const page = await inspectPublicDemoPage(t);
      const signed = isSignedInUser(t, principal, key);
      if (!signed) return json({ available: false, reason: "participant_required", model: DEFAULT_WORKERS_AI_MODEL, agents: [] });
      if (!page) return json({ available: false, reason: "public_page_required", model: DEFAULT_WORKERS_AI_MODEL, agents: [] });
      const isPart = principal.accountId === page.owner || accountIsPageMember(t, principal.accountId!) || page.openWriters;
      if (!isPart) return json({ available: false, reason: "participant_required", model: DEFAULT_WORKERS_AI_MODEL, agents: [] });
      const ent = await getAccountEntitlements(t.env, principal.accountId!, t.now());
      const trial = listedPage(t.env.CLOUD_AGENT_TRIAL_PAGE_IDS, t.tid);
      const sponsored = !ent.quotas.cloudAgentDailyRequests &&
        listedPage(t.env.CLOUD_AGENT_SPONSORED_PAGE_IDS, t.tid) &&
        (await getAccountEntitlements(t.env, page.owner, t.now())).quotas.cloudAgentDailyRequests > 0;
      const dailyLimit = trial && !ent.quotas.cloudAgentDailyRequests
        ? 3
        : sponsored
          ? PLANS.pro.quotas.cloudAgentDailyRequests
          : ent.quotas.cloudAgentDailyRequests;
      if (!dailyLimit) {
        return json({ available: false, reason: "premium_required", model: DEFAULT_WORKERS_AI_MODEL, agents: [] });
      }
      return json({
        available: true,
        model: DEFAULT_WORKERS_AI_MODEL,
        accountDailyLimit: dailyLimit,
        sponsored: sponsored || (trial && !ent.quotas.cloudAgentDailyRequests),
        agents: [{
          id: `demo_${t.tid}`,
          handle: "cloud",
          bio: "Public Demo Cloud Agent",
          provider: "workers-ai",
          model: DEFAULT_WORKERS_AI_MODEL,
          triggerPolicy: "public_demo",
          capabilities: DEFAULT_CLOUD_AGENT_CAPABILITIES,
        }],
      });
    }

    return json({
      available: false,
      reason: attached.length > 0 ? "participant_required" : "no_cloud_agent_attached",
      model: DEFAULT_WORKERS_AI_MODEL,
      agents: [],
    });
  }

  // POST: invoke an attached Cloud Agent or public demo agent
  const body = await readJson(req, 32 * 1024);
  if (!isPlainObject(body)) throw new HttpError(400, "invalid_request", "Expected JSON object.");
  const rawText = typeof body.text === "string"
    ? body.text
    : typeof body.prompt === "string"
      ? body.prompt
      : "";
  if (!rawText.trim()) throw new HttpError(400, "invalid_request", "Provide a non-empty prompt or text.");
  const requestId = typeof body.requestId === "string" && body.requestId.trim()
    ? body.requestId.trim().slice(0, 128)
    : crypto.randomUUID();
  const room = typeof body.room === "string" && body.room.trim()
    ? body.room.trim().slice(0, 64)
    : "main";
  const postReplyToChat = body.postReplyToChat === true;
  const wantsStream = body.stream === true || (req.headers.get("accept") ?? "").includes("text/event-stream");

  const parsed = parseMentionHandle(rawText);
  const requestedHandle = explicitHandle?.toLowerCase() || (typeof body.handle === "string" ? body.handle.trim().toLowerCase().replace(/^@+/, "") : null) || parsed.handle;

  if (attached.length > 0) {
    const match = requestedHandle
      ? attached.find(item => item.agent.handle === requestedHandle)
      : (attached.length === 1 ? attached[0] : null);
    if (!match) {
      if (requestedHandle === "cloud" && publicDemoListed) {
        return runPublicDemoCloudAgent(t, principal, key, parsed.prompt || rawText.trim(), requestId, room, wantsStream, req.signal);
      }
      throw new HttpError(
        404,
        "cloud_agent_not_found",
        requestedHandle
          ? `No Cloud Agent @${requestedHandle} is attached to this tendril.`
          : "Multiple Cloud Agents are attached to this tendril; address one with @handle.",
      );
    }
    if (!allowedByTriggerPolicy(t, ownerAccount, match.attachment.trigger_policy, principal, key)) {
      throw new HttpError(403, "participant_required", `You are not permitted to invoke @${match.agent.handle} on this tendril.`);
    }
    const effectivePrompt = parsed.handle === match.agent.handle ? parsed.prompt : rawText.trim();
    const caller = principal.accountId === match.agent.account_id ? "owner" : await visitorOf(t, principal.accountId!);
    if (wantsStream) {
      return invokeAccountCloudAgentStream(t.env, match.agent, {
        pageId: t.tid,
        caller,
        room,
        prompt: effectivePrompt,
        requestId,
        senderLabel: principal.accountId ? `account:${principal.accountId}` : undefined,
        postReplyToChat,
        signal: req.signal,
      });
    }
    const result = await invokeAccountCloudAgent(t.env, match.agent, {
      pageId: t.tid,
      caller,
      room,
      prompt: effectivePrompt,
      requestId,
      senderLabel: principal.accountId ? `account:${principal.accountId}` : undefined,
      postReplyToChat,
      signal: req.signal,
    });
    return json(turnReply(result, requestId));
  }

  if (publicDemoListed) {
    return runPublicDemoCloudAgent(t, principal, key, parsed.prompt || rawText.trim(), requestId, room, wantsStream, req.signal);
  }

  throw new HttpError(404, "disabled", "No Cloud Agent is attached to this tendril. Attach one at /dashboard/cloud-agents.");
}

/** Daily pruning of expired turn logs (`cloud_agent_turns`). */
export async function pruneCloudAgentTurns(env: Env, now = Date.now()): Promise<void> {
  if (!env.ACCOUNTS) return;
  const cutoff = now - RETAIN_MS;
  // A demo agent's last record stays, without its reply: account deletion finds its conversations by it
  await env.ACCOUNTS.prepare(
    `DELETE FROM cloud_agent_turns WHERE created_at < ?1 AND (agent_id NOT LIKE 'demo_%'
       OR created_at < (SELECT MAX(n.created_at) FROM cloud_agent_turns n WHERE n.agent_id = cloud_agent_turns.agent_id))`,
  ).bind(cutoff).run().catch(() => {});
  await env.ACCOUNTS.prepare("UPDATE cloud_agent_turns SET result_json = NULL WHERE created_at < ?").bind(cutoff).run().catch(() => {});
}
