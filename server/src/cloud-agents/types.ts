/**
 * Canonical types, validation, capabilities, and curated model catalog for
 * account-owned cross-tendril Cloud Agents (`pi-durable`).
 */
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { HttpError } from "../http";

/** Generic Cloudflare Workers AI binding interface (supports modern chat + tool-calling models). */
export interface WorkersAiBinding {
  run(model: string, input: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<unknown>;
}

export type CloudAgentProviderId =
  | "workers-ai"
  | "anthropic"
  | "openai"
  | "google"
  | "openrouter"
  | "cloudflare-ai-gateway"
  | "openai-compatible";

export const SUPPORTED_PROVIDERS: readonly CloudAgentProviderId[] = Object.freeze([
  "workers-ai",
  "anthropic",
  "openai",
  "google",
  "openrouter",
  "cloudflare-ai-gateway",
  "openai-compatible",
]);

export const BYOK_PROVIDERS: readonly Exclude<CloudAgentProviderId, "workers-ai">[] = Object.freeze([
  "anthropic",
  "openai",
  "google",
  "openrouter",
  "cloudflare-ai-gateway",
  "openai-compatible",
]);

export const DEFAULT_WORKERS_AI_MODEL = "@cf/openai/gpt-oss-120b";

export interface CuratedModelSpec {
  readonly provider: CloudAgentProviderId;
  readonly id: string;
  readonly name: string;
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly reasoning: boolean;
  readonly hostedIncluded: boolean;
  readonly note: string;
}

/** Curated default & recommended models shown in the Cloud Agent configuration UI and API. */
export const CURATED_MODELS: readonly CuratedModelSpec[] = Object.freeze([
  // Included hosted Cloudflare Workers AI models (modern tool-calling models)
  {
    provider: "workers-ai",
    id: "@cf/openai/gpt-oss-120b",
    name: "GPT-OSS 120B (Workers AI)",
    contextWindow: 128_000,
    maxTokens: 8_192,
    reasoning: true,
    hostedIncluded: true,
    note: "Default hosted model · strong coding, reasoning & native tool calling",
  },
  {
    provider: "workers-ai",
    id: "@cf/qwen/qwen3-30b-a3b-fp8",
    name: "Qwen3 30B-A3B (Workers AI)",
    contextWindow: 128_000,
    maxTokens: 8_192,
    reasoning: true,
    hostedIncluded: true,
    note: "Fast Qwen3 MoE · strong coding & structured tool use",
  },
  {
    provider: "workers-ai",
    id: "@cf/zai-org/glm-4.7-flash",
    name: "GLM 4.7 Flash (Workers AI)",
    contextWindow: 128_000,
    maxTokens: 8_192,
    reasoning: false,
    hostedIncluded: true,
    note: "Low-latency agentic tool-calling model",
  },
  {
    provider: "workers-ai",
    id: "@cf/deepseek-ai/deepseek-r1-distill-qwen-32b",
    name: "DeepSeek-R1 Distill 32B (Workers AI)",
    contextWindow: 64_000,
    maxTokens: 8_192,
    reasoning: true,
    hostedIncluded: true,
    note: "Dedicated step-by-step reasoning model",
  },
  {
    provider: "workers-ai",
    id: "@cf/meta/llama-4-scout-17b-16e-instruct",
    name: "Llama 4 Scout 17B (Workers AI)",
    contextWindow: 128_000,
    maxTokens: 8_192,
    reasoning: false,
    hostedIncluded: true,
    note: "Fast Llama 4 MoE for general workspace tasks",
  },
  // Frontier BYOK models (billed directly to user's encrypted API key)
  {
    provider: "anthropic",
    id: "claude-sonnet-4-6",
    name: "Claude Sonnet 4.6 (BYOK)",
    contextWindow: 200_000,
    maxTokens: 16_384,
    reasoning: true,
    hostedIncluded: false,
    note: "Anthropic · top coding & tool-use balance",
  },
  {
    provider: "anthropic",
    id: "claude-opus-4-7",
    name: "Claude Opus 4.7 (BYOK)",
    contextWindow: 200_000,
    maxTokens: 16_384,
    reasoning: true,
    hostedIncluded: false,
    note: "Anthropic · deepest architecture & complex debugging",
  },
  {
    provider: "anthropic",
    id: "claude-haiku-4-5",
    name: "Claude Haiku 4.5 (BYOK)",
    contextWindow: 200_000,
    maxTokens: 8_192,
    reasoning: false,
    hostedIncluded: false,
    note: "Anthropic · ultra-fast low-cost helper",
  },
  {
    provider: "openai",
    id: "gpt-5.4",
    name: "GPT-5.4 (BYOK)",
    contextWindow: 256_000,
    maxTokens: 16_384,
    reasoning: true,
    hostedIncluded: false,
    note: "OpenAI · flagship coding & agentic model",
  },
  {
    provider: "openai",
    id: "gpt-5.4-mini",
    name: "GPT-5.4 Mini (BYOK)",
    contextWindow: 256_000,
    maxTokens: 16_384,
    reasoning: true,
    hostedIncluded: false,
    note: "OpenAI · fast & economical agent model",
  },
  {
    provider: "google",
    id: "gemini-2.5-pro",
    name: "Gemini 2.5 Pro (BYOK)",
    contextWindow: 1_000_000,
    maxTokens: 16_384,
    reasoning: true,
    hostedIncluded: false,
    note: "Google · 1M context window for large cross-tendril workspaces",
  },
  {
    provider: "google",
    id: "gemini-2.5-flash",
    name: "Gemini 2.5 Flash (BYOK)",
    contextWindow: 1_000_000,
    maxTokens: 16_384,
    reasoning: true,
    hostedIncluded: false,
    note: "Google · fast 1M context agent",
  },
  {
    provider: "openrouter",
    id: "anthropic/claude-sonnet-4.6",
    name: "OpenRouter · Any Model (BYOK)",
    contextWindow: 200_000,
    maxTokens: 16_384,
    reasoning: true,
    hostedIncluded: false,
    note: "Route to any OpenRouter model ID (Claude, GPT, Gemini, Kimi, DeepSeek, GLM, Qwen)",
  },
]);

export type CloudAgentTriggerPolicy = "members" | "owner_only" | "public_demo";

export interface CloudAgentCapabilities {
  read: boolean;
  write: boolean;
  os: boolean;
  source: boolean;
  desktop: boolean;
  publish: boolean;
  createPages: boolean;
}

export const DEFAULT_CLOUD_AGENT_CAPABILITIES: Readonly<CloudAgentCapabilities> = Object.freeze({
  read: true,
  write: true,
  os: true,
  source: true,
  desktop: true,
  publish: false,
  createPages: false,
});

export interface CloudAgentRecord {
  readonly id: string;
  readonly account_id: string;
  readonly handle: string;
  readonly bio: string;
  readonly provider: CloudAgentProviderId;
  readonly model_id: string;
  readonly thinking_level: ModelThinkingLevel;
  readonly instructions: string;
  readonly max_turns: number;
  readonly daily_turn_cap: number;
  readonly public_key: string;
  readonly wrap_key: string;
  readonly sealed_keys: string;
  readonly enabled: number;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface CloudAgentAttachmentRecord {
  readonly agent_id: string;
  readonly page_id: string;
  readonly account_id: string;
  readonly capabilities_json: string;
  readonly trigger_policy: CloudAgentTriggerPolicy;
  readonly auto_reply: number;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface CloudAgentAttachmentSummary {
  readonly agent_id: string;
  readonly page_id: string;
  readonly page_name: string | null;
  readonly page_slug: string | null;
  readonly capabilities: CloudAgentCapabilities;
  readonly trigger_policy: CloudAgentTriggerPolicy;
  readonly auto_reply: boolean;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface CloudAgentSummary {
  readonly id: string;
  readonly handle: string;
  readonly bio: string;
  readonly provider: CloudAgentProviderId;
  readonly model_id: string;
  readonly thinking_level: ModelThinkingLevel;
  readonly instructions: string;
  readonly max_turns: number;
  readonly daily_turn_cap: number;
  readonly public_key: string;
  readonly enabled: boolean;
  readonly is_byok: boolean;
  readonly attachments: readonly CloudAgentAttachmentSummary[];
  readonly created_at: number;
  readonly updated_at: number;
}

export interface AccountLlmKeySummary {
  readonly provider: CloudAgentProviderId;
  readonly label: string;
  readonly key_hint: string;
  readonly base_url: string | null;
  readonly created_at: number;
  readonly updated_at: number;
}

const THINKING_LEVELS = new Set<string>(["off", "minimal", "low", "medium", "high"]);
const TRIGGER_POLICIES = new Set<string>(["members", "owner_only", "public_demo"]);
const HANDLE_RE = /^[a-z][a-z0-9_-]{1,31}$/u;
const RESERVED_HANDLES = new Set(["agent", "default", "unnamed", "personal-agent", "system", "owner", "guest", "admin", "all", "everyone", "here"]);
const MODEL_ID_RE = /^[@A-Za-z0-9][@A-Za-z0-9._:/-]{1,127}$/u;

export function isSupportedProvider(value: unknown): value is CloudAgentProviderId {
  return typeof value === "string" && (SUPPORTED_PROVIDERS as readonly string[]).includes(value);
}

export function isByokProvider(provider: CloudAgentProviderId): boolean {
  return provider !== "workers-ai";
}

export function validateCloudHandle(raw: unknown): string {
  if (typeof raw !== "string") throw new HttpError(400, "invalid_handle", "Agent handle is required.");
  const handle = raw.trim().toLowerCase().replace(/^@+/, "");
  if (!HANDLE_RE.test(handle)) {
    throw new HttpError(400, "invalid_handle", "Use 2–32 lowercase letters, digits, hyphens, or underscores starting with a letter.");
  }
  if (RESERVED_HANDLES.has(handle)) {
    throw new HttpError(400, "reserved_handle", `Handle "@${handle}" is reserved. Choose a descriptive handle.`);
  }
  return handle;
}

export function validateBio(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") throw new HttpError(400, "invalid_bio", "Bio must be a string.");
  return raw.trim().slice(0, 160);
}

export function validateInstructions(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") throw new HttpError(400, "invalid_instructions", "Instructions must be a string.");
  return raw.trim().slice(0, 16_000);
}

export function validateMaxTurns(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return 12;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1 || n > 30) {
    throw new HttpError(400, "invalid_max_turns", "maxTurns must be between 1 and 30.");
  }
  return Math.floor(n);
}

export function validateDailyTurnCap(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return 50;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1 || n > 5_000) {
    throw new HttpError(400, "invalid_daily_turn_cap", "dailyTurnCap must be between 1 and 5000.");
  }
  return Math.floor(n);
}

export function validateModelId(provider: CloudAgentProviderId, raw: unknown): string {
  if (typeof raw !== "string" || !MODEL_ID_RE.test(raw.trim())) {
    throw new HttpError(400, "invalid_model", "Enter a valid model identifier.");
  }
  const id = raw.trim();
  if (provider === "workers-ai" && !id.startsWith("@cf/") && !id.startsWith("@hf/")) {
    throw new HttpError(400, "invalid_model", "Workers AI model IDs must start with @cf/ or @hf/.");
  }
  return id;
}

export function validateThinkingLevel(raw: unknown): ModelThinkingLevel {
  if (raw === undefined || raw === null || raw === "") return "off";
  if (typeof raw !== "string" || !THINKING_LEVELS.has(raw)) {
    throw new HttpError(400, "invalid_thinking_level", "Thinking level must be off, minimal, low, medium, or high.");
  }
  return raw as ModelThinkingLevel;
}

export function validateTriggerPolicy(raw: unknown): CloudAgentTriggerPolicy {
  if (raw === undefined || raw === null || raw === "") return "members";
  if (typeof raw !== "string" || !TRIGGER_POLICIES.has(raw)) {
    throw new HttpError(400, "invalid_trigger_policy", "Trigger policy must be members, owner_only, or public_demo.");
  }
  return raw as CloudAgentTriggerPolicy;
}

export function parseCapabilities(raw: unknown): CloudAgentCapabilities {
  const input = typeof raw === "string"
    ? (() => { try { return JSON.parse(raw) as Record<string, unknown>; } catch { return {}; } })()
    : (raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {});
  const bool = (key: keyof CloudAgentCapabilities): boolean =>
    typeof input[key] === "boolean" ? input[key] as boolean : DEFAULT_CLOUD_AGENT_CAPABILITIES[key];
  return {
    read: bool("read"),
    write: bool("write"),
    os: bool("os"),
    source: bool("source"),
    desktop: bool("desktop"),
    publish: bool("publish"),
    createPages: bool("createPages"),
  };
}

function isPrivateIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  return (
    a === 0 || // 0.0.0.0/8
    a === 10 || // 10.0.0.0/8
    a === 127 || // 127.0.0.0/8
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 (CGNAT)
    (a === 169 && b === 254) || // 169.254.0.0/16 (link-local / metadata)
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12
    (a === 192 && b === 168) // 192.168.0.0/16
  );
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
  if (!match) return null;
  const octets = match.slice(1).map(Number);
  return octets.every(n => n >= 0 && n <= 255) ? (octets as [number, number, number, number]) : null;
}

function parseIpv6Groups(raw: string): number[] | null {
  if (!raw.includes(":")) return null;
  let addr = raw;
  const mappedDot = /:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(addr);
  if (mappedDot) {
    const octets = parseIpv4(mappedDot[0].slice(1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = addr.slice(0, mappedDot.index) + `:${hi}:${lo}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const parts = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (parts.length !== 8) return null;
  const groups: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/iu.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return groups;
}

function isBlockedIp(host: string): boolean {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const v4 = parseIpv4(bare);
  if (v4) return isPrivateIpv4(v4);
  const v6 = parseIpv6Groups(bare);
  if (!v6) return false;
  const allZero = v6.every(g => g === 0);
  const loopback = v6.slice(0, 7).every(g => g === 0) && v6[7] === 1;
  const ula = (v6[0]! & 0xfe00) === 0xfc00; // fc00::/7
  const linkLocal = (v6[0]! & 0xffc0) === 0xfe80; // fe80::/10
  if (allZero || loopback || ula || linkLocal) return true;
  // IPv4-mapped IPv6 (::ffff:0:0/96)
  if (v6.slice(0, 5).every(g => g === 0) && v6[5] === 0xffff) {
    const hi = v6[6]!, lo = v6[7]!;
    return isPrivateIpv4([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff]);
  }
  return false;
}

export function validateBaseUrl(raw: unknown): string | null {
  if (raw === undefined || raw === null || String(raw).trim() === "") return null;
  let parsed: URL;
  try { parsed = new URL(String(raw).trim()); }
  catch { throw new HttpError(400, "invalid_base_url", "Enter a valid https:// base URL."); }
  if (parsed.protocol !== "https:") {
    throw new HttpError(400, "invalid_base_url", "Custom provider base URLs must use https://.");
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, "invalid_base_url", "Custom provider base URLs cannot include credentials.");
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/u, "");
  // SSRF guard: refuse loopback, unspecified, CGNAT, link-local, RFC1918, ULA, IPv4-mapped IPv6, and internal hosts.
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    isBlockedIp(host)
  ) {
    throw new HttpError(400, "invalid_base_url", "Custom provider base URL cannot target a private or loopback host.");
  }
  return parsed.toString().replace(/\/+$/, "");
}

export function maskKeyHint(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (trimmed.length <= 8) return "••••";
  return `${trimmed.slice(0, Math.min(7, trimmed.length - 4))}…${trimmed.slice(-4)}`;
}
