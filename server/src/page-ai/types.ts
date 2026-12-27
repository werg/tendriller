/**
 * Types, curated model catalog, unit weights, and validation for stateless
 * per-tendril Page AI Compute (`/_tendril/ai/*`).
 */
import { HttpError } from "../http";
import {
  DEFAULT_WORKERS_AI_MODEL,
  isSupportedProvider,
  validateModelId,
  type CloudAgentProviderId,
} from "../cloud-agents/types";

export type PageAiTaskKind = "chat" | "decide" | "image" | "embed" | "audio";
export type PageAiCallerPolicy = "owner_only" | "members" | "visitors";

export interface PageAiTasks {
  chat: boolean;
  decide: boolean;
  image: boolean;
  embed: boolean;
  audio: boolean;
}

export const DEFAULT_PAGE_AI_TASKS: Readonly<PageAiTasks> = Object.freeze({
  chat: true,
  decide: true,
  image: true,
  embed: true,
  audio: true,
});

/**
 * Unified AI Compute Unit weights (shared with Cloud Agent turns in `usage_periods.cloud_agent_turns`).
 * BYOK calls always charge 0 hosted units.
 */
export const PAGE_AI_UNIT_COSTS: Readonly<Record<PageAiTaskKind, number>> = Object.freeze({
  chat: 1,
  decide: 1,
  embed: 1,
  audio: 1,
  image: 3,
});

export const DEFAULT_PAGE_AI_MODELS = Object.freeze({
  chat: DEFAULT_WORKERS_AI_MODEL,
  decide: "@cf/zai-org/glm-4.7-flash",
  image: "@cf/black-forest-labs/flux-1-schnell",
  embed: "@cf/baai/bge-m3",
  audio: "@cf/openai/whisper-large-v3-turbo",
});

export interface PageAiModelCatalogEntry {
  readonly task: PageAiTaskKind;
  readonly provider: CloudAgentProviderId;
  readonly id: string;
  readonly name: string;
  readonly units: number;
  readonly note: string;
}

export const PAGE_AI_CURATED_MODELS: readonly PageAiModelCatalogEntry[] = Object.freeze([
  // Chat / JSON / Vision (Workers AI included)
  { task: "chat", provider: "workers-ai", id: "@cf/openai/gpt-oss-120b", name: "GPT-OSS 120B (Workers AI)", units: 1, note: "Default · flagship coding, reasoning & JSON extraction" },
  { task: "chat", provider: "workers-ai", id: "@cf/qwen/qwen3-30b-a3b-fp8", name: "Qwen3 30B-A3B (Workers AI)", units: 1, note: "Fast Qwen3 MoE for structured generation" },
  { task: "chat", provider: "workers-ai", id: "@cf/zai-org/glm-4.7-flash", name: "GLM 4.7 Flash (Workers AI)", units: 1, note: "Ultra-fast chat & extraction" },
  { task: "chat", provider: "workers-ai", id: "@cf/meta/llama-4-scout-17b-16e-instruct", name: "Llama 4 Scout 17B Vision (Workers AI)", units: 1, note: "Multimodal vision + text" },
  // Chat BYOK presets (0 hosted units)
  { task: "chat", provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6 (BYOK)", units: 0, note: "Anthropic · 0 hosted units" },
  { task: "chat", provider: "openai", id: "gpt-5.4-mini", name: "GPT-5.4 Mini (BYOK)", units: 0, note: "OpenAI · 0 hosted units" },
  { task: "chat", provider: "google", id: "gemini-2.5-flash", name: "Gemini 2.5 Flash (BYOK)", units: 0, note: "Google · 0 hosted units" },
  { task: "chat", provider: "openrouter", id: "anthropic/claude-sonnet-4.6", name: "OpenRouter (BYOK)", units: 0, note: "Any OpenRouter model · 0 hosted units" },
  // Decision / Classifier
  { task: "decide", provider: "workers-ai", id: "@cf/zai-org/glm-4.7-flash", name: "GLM 4.7 Flash Classifier (Workers AI)", units: 1, note: "Fast structured choice/bool/score decisions" },
  { task: "decide", provider: "workers-ai", id: "@cf/meta/llama-4-scout-17b-16e-instruct", name: "Llama 4 Scout Classifier (Workers AI)", units: 1, note: "Multimodal & text triage" },
  { task: "decide", provider: "workers-ai", id: "@cf/openai/gpt-oss-120b", name: "GPT-OSS 120B Decision (Workers AI)", units: 1, note: "High-accuracy complex routing & rubric scoring" },
  // Image Generation
  { task: "image", provider: "workers-ai", id: "@cf/black-forest-labs/flux-1-schnell", name: "FLUX.1 Schnell (Workers AI)", units: 1, note: "Default · fast high-quality image generation (1 unit)" },
  { task: "image", provider: "workers-ai", id: "@cf/leonardo/lucid-origin", name: "Lucid Origin (Workers AI)", units: 2, note: "Stylized illustrations & UI graphics (2 units)" },
  { task: "image", provider: "openai", id: "gpt-image-1", name: "GPT Image 1 (BYOK)", units: 0, note: "OpenAI · 0 hosted units" },
  // Embeddings (for sqlite-vec hybrid search)
  { task: "embed", provider: "workers-ai", id: "@cf/baai/bge-m3", name: "BGE-M3 1024-dim (Workers AI)", units: 1, note: "Default · multilingual dense embeddings for sqlite-vec" },
  { task: "embed", provider: "workers-ai", id: "@cf/baai/bge-small-en-v1.5", name: "BGE Small EN 384-dim (Workers AI)", units: 1, note: "Compact 384-dim English embeddings" },
  { task: "embed", provider: "openai", id: "text-embedding-3-small", name: "OpenAI Embedding 3 Small (BYOK)", units: 0, note: "OpenAI · 0 hosted units" },
  // Audio STT
  { task: "audio", provider: "workers-ai", id: "@cf/openai/whisper-large-v3-turbo", name: "Whisper Large v3 Turbo (Workers AI)", units: 1, note: "Default · fast multilingual speech-to-text" },
  { task: "audio", provider: "openai", id: "gpt-4o-mini-transcribe", name: "GPT-4o Mini Transcribe (BYOK)", units: 0, note: "OpenAI · 0 hosted units" },
]);

export interface PageAiConfigRecord {
  readonly page_id: string;
  readonly account_id: string;
  readonly enabled: number;
  readonly provider: CloudAgentProviderId;
  readonly default_chat_model: string;
  readonly default_decide_model: string;
  readonly default_image_model: string;
  readonly default_embed_model: string;
  readonly default_audio_model: string;
  readonly tasks_json: string;
  readonly caller_policy: PageAiCallerPolicy;
  readonly daily_unit_cap: number;
  readonly allow_model_override: number;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface PageAiConfigSummary {
  readonly page_id: string;
  readonly page_name: string | null;
  readonly enabled: boolean;
  readonly provider: CloudAgentProviderId;
  readonly is_byok: boolean;
  readonly models: {
    readonly chat: string;
    readonly decide: string;
    readonly image: string;
    readonly embed: string;
    readonly audio: string;
  };
  readonly tasks: PageAiTasks;
  readonly caller_policy: PageAiCallerPolicy;
  readonly daily_unit_cap: number;
  readonly allow_model_override: boolean;
  readonly units_used_today: number;
  readonly created_at: number;
  readonly updated_at: number;
}

const CALLER_POLICIES = new Set<string>(["owner_only", "members", "visitors"]);

/** Which BYOK providers natively support non-chat HTTP APIs directly via their stored API key. */
export function providerSupportsTaskNatively(provider: CloudAgentProviderId, task: PageAiTaskKind): boolean {
  if (provider === "workers-ai") return true;
  if (task === "chat" || task === "decide") return true;
  if (provider === "openai" || provider === "openai-compatible") return true;
  if (provider === "openrouter" && task === "embed") return true;
  return false;
}

/** Default model for a `(provider, task)` pair when switching providers without explicit model IDs. */
export function defaultModelForProviderTask(provider: CloudAgentProviderId, task: PageAiTaskKind): string {
  const hit = PAGE_AI_CURATED_MODELS.find(m => m.provider === provider && m.task === task);
  if (hit) return hit.id;
  if (provider === "workers-ai") return DEFAULT_PAGE_AI_MODELS[task];
  if (task === "chat" || task === "decide") {
    switch (provider) {
      case "anthropic": return task === "decide" ? "claude-haiku-4-5" : "claude-sonnet-4-6";
      case "openai": return "gpt-5.4-mini";
      case "google": return "gemini-2.5-flash";
      case "openrouter": return "anthropic/claude-sonnet-4.6";
      case "cloudflare-ai-gateway": return "openai/gpt-4o-mini";
      case "openai-compatible": return "gpt-4o-mini";
    }
  }
  return DEFAULT_PAGE_AI_MODELS[task];
}

export function validatePageAiProvider(raw: unknown): CloudAgentProviderId {
  if (raw === undefined || raw === null || raw === "") return "workers-ai";
  if (!isSupportedProvider(raw)) {
    throw new HttpError(400, "invalid_provider", "Unsupported AI provider.");
  }
  return raw;
}

export function validatePageAiCallerPolicy(raw: unknown): PageAiCallerPolicy {
  if (raw === undefined || raw === null || raw === "") return "owner_only";
  if (typeof raw !== "string" || !CALLER_POLICIES.has(raw)) {
    throw new HttpError(400, "invalid_caller_policy", "Caller policy must be owner_only, members, or visitors.");
  }
  return raw as PageAiCallerPolicy;
}

export function validatePageAiDailyCap(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return 50;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1 || n > 10_000) {
    throw new HttpError(400, "invalid_daily_cap", "dailyUnitCap must be between 1 and 10000.");
  }
  return Math.floor(n);
}

export function parsePageAiTasks(raw: unknown): PageAiTasks {
  const input = typeof raw === "string"
    ? (() => { try { return JSON.parse(raw) as Record<string, unknown>; } catch { return {}; } })()
    : (raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {});
  const bool = (k: keyof PageAiTasks) => typeof input[k] === "boolean" ? (input[k] as boolean) : DEFAULT_PAGE_AI_TASKS[k];
  return {
    chat: bool("chat"),
    decide: bool("decide"),
    image: bool("image"),
    embed: bool("embed"),
    audio: bool("audio"),
  };
}

export function validateTaskModel(provider: CloudAgentProviderId, task: PageAiTaskKind, raw: unknown): string {
  const effectiveProvider: CloudAgentProviderId = providerSupportsTaskNatively(provider, task) ? provider : "workers-ai";
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return defaultModelForProviderTask(effectiveProvider, task);
  }
  return validateModelId(effectiveProvider, raw);
}
