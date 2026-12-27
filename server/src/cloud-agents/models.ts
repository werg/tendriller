/**
 * Model provider wiring for account-owned Cloud Agents (`@earendil-works/pi-ai`).
 *
 * Tree-shaking note: imports ONLY individual providers (`anthropic`, `openai`,
 * `google`, `openrouter`, `cloudflare-ai-gateway`) and `openai-completions` —
 * never `providers/all` — to avoid bundling Node-only SDKs like AWS Bedrock.
 */
import {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  getCurrentSystemPrompt,
  getCurrentTools,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type AuthContext,
  type Message,
  type Model,
  type Models,
  type Provider,
  type ProviderStreams,
  type SimpleStreamOptions,
  type StreamOptions,
  type TextContent,
  type ThinkingContent,
  type Tool,
  type ToolCall,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai";
import { stream as streamOpenAICompletions, streamSimple as streamSimpleOpenAICompletions } from "@earendil-works/pi-ai/api/openai-completions";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { cloudflareAIGatewayProvider } from "@earendil-works/pi-ai/providers/cloudflare-ai-gateway";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import type { Env } from "../env";
import { HttpError } from "../http";
import { createAccountCredentialStore, readUnsealedLlmKey } from "./keys";
import {
  CURATED_MODELS,
  DEFAULT_WORKERS_AI_MODEL,
  type CloudAgentProviderId,
  type WorkersAiBinding,
} from "./types";

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

/** Empty AuthContext so BYOK providers never fall back to host Worker environment secrets. */
const ISOLATED_AUTH_CONTEXT: AuthContext = {
  env: async () => undefined,
  fileExists: async () => false,
};

function zeroUsage(input = 0, output = 0): Usage {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { ...ZERO_COST },
  };
}

function textFromContent(content: string | readonly { type: string; text?: string }[]): string {
  if (typeof content === "string") return content;
  const parts: string[] = [];
  for (const part of content) {
    if (part.type === "text" && typeof part.text === "string") parts.push(part.text);
  }
  return parts.join("\n");
}

/** Convert a normalized `pi-ai` `TranscriptContext` into OpenAI-compatible chat messages for Workers AI. */
export function transcriptToWorkersAiPayload(
  context: TranscriptContext,
  options?: StreamOptions | SimpleStreamOptions,
): { messages: Record<string, unknown>[]; tools?: Record<string, unknown>[]; max_tokens?: number; temperature?: number } {
  const messages: Record<string, unknown>[] = [];
  const systemPrompt = getCurrentSystemPrompt(context.messages);
  if (systemPrompt.trim()) {
    messages.push({ role: "system", content: systemPrompt });
  }

  for (const msg of context.messages as readonly Message[]) {
    if (msg.role === "system") continue;
    if (msg.role === "user") {
      messages.push({ role: "user", content: textFromContent(msg.content) });
      continue;
    }
    if (msg.role === "assistant") {
      const textParts: string[] = [];
      const toolCalls: Record<string, unknown>[] = [];
      for (const block of msg.content) {
        if (block.type === "text" && block.text) textParts.push(block.text);
        else if (block.type === "toolCall") {
          toolCalls.push({
            id: block.id,
            type: "function",
            function: {
              name: block.name,
              arguments: JSON.stringify(block.arguments ?? {}),
            },
          });
        }
      }
      const out: Record<string, unknown> = {
        role: "assistant",
        content: textParts.join("\n") || (toolCalls.length ? null : ""),
      };
      if (toolCalls.length) out.tool_calls = toolCalls;
      messages.push(out);
      continue;
    }
    if (msg.role === "toolResult") {
      messages.push({
        role: "tool",
        tool_call_id: msg.toolCallId,
        name: msg.toolName,
        content: textFromContent(msg.content) || (msg.isError ? "Tool returned an error." : "OK"),
      });
    }
  }

  const tools = getCurrentTools(context.messages);
  const formattedTools = tools.length
    ? tools.map((tool: Tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }))
    : undefined;

  const payload: {
    messages: Record<string, unknown>[];
    tools?: Record<string, unknown>[];
    max_tokens?: number;
    temperature?: number;
  } = { messages };
  if (formattedTools) payload.tools = formattedTools;
  if (typeof options?.maxTokens === "number" && options.maxTokens > 0) {
    payload.max_tokens = Math.min(options.maxTokens, 8_192);
  }
  if (typeof options?.temperature === "number" && Number.isFinite(options.temperature)) {
    payload.temperature = options.temperature;
  }
  return payload;
}

interface ParsedWorkersAiResult {
  text: string;
  thinking: string;
  toolCalls: ToolCall[];
  usage: Usage;
  stopReason: "stop" | "length" | "toolUse";
  responseId?: string;
}

function parseJsonObject(raw: unknown): { value: Record<string, unknown>; error?: string } {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return { value: raw as Record<string, unknown> };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return { value: {} };
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { value: parsed as Record<string, unknown> };
      }
      return { value: {}, error: `Expected JSON object for tool arguments, got: ${trimmed.slice(0, 200)}` };
    } catch (err) {
      return {
        value: {},
        error: `Invalid tool arguments JSON (${err instanceof Error ? err.message : String(err)}): ${trimmed.slice(0, 200)}`,
      };
    }
  }
  return { value: {} };
}

/**
 * Parse both OpenAI-shaped (`{ choices: [{ message: { content, tool_calls, reasoning_content } }], usage }`)
 * and legacy/native Workers AI (`{ response, tool_calls, usage }`) outputs.
 */
export function parseWorkersAiResponse(raw: unknown): ParsedWorkersAiResult {
  const data = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  let text = "";
  let thinking = "";
  let rawToolCalls: unknown[] = [];
  let finishReason = "";
  let responseId: string | undefined;

  if (typeof data.id === "string") responseId = data.id;

  const choices = Array.isArray(data.choices) ? data.choices : null;
  if (choices && choices.length > 0 && choices[0] && typeof choices[0] === "object") {
    const choice = choices[0] as Record<string, unknown>;
    if (typeof choice.finish_reason === "string") finishReason = choice.finish_reason;
    const msg = (choice.message && typeof choice.message === "object" ? choice.message : {}) as Record<string, unknown>;
    if (typeof msg.content === "string") text = msg.content;
    else if (Array.isArray(msg.content)) text = textFromContent(msg.content as { type: string; text?: string }[]);
    if (typeof msg.reasoning_content === "string") thinking = msg.reasoning_content;
    else if (typeof msg.reasoning === "string") thinking = msg.reasoning;
    if (Array.isArray(msg.tool_calls)) rawToolCalls = msg.tool_calls;
  } else {
    if (typeof data.response === "string") text = data.response;
    else if (data.response && typeof data.response === "object") text = JSON.stringify(data.response);
    if (typeof data.reasoning_content === "string") thinking = data.reasoning_content;
    if (Array.isArray(data.tool_calls)) rawToolCalls = data.tool_calls;
  }

  // Some reasoning models emit <think>...</think> inline inside text when reasoning_content is absent.
  if (!thinking && text.includes("<think>") && text.includes("</think>")) {
    const match = text.match(/<think>([\s\S]*?)<\/think>\s*/);
    if (match && match[1] !== undefined) {
      thinking = match[1].trim();
      text = text.replace(match[0], "").trim();
    }
  }

  const toolCalls: ToolCall[] = [];
  for (let i = 0; i < rawToolCalls.length; i++) {
    const item = rawToolCalls[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const fn = (rec.function && typeof rec.function === "object" ? rec.function : rec) as Record<string, unknown>;
    const name = typeof fn.name === "string" ? fn.name.trim() : "";
    if (!name) continue;
    const id = typeof rec.id === "string" && rec.id.trim()
      ? rec.id.trim()
      : `call_${Date.now().toString(36)}_${i}`;
    const parsedArgs = parseJsonObject(fn.arguments);
    const tc: ToolCall = {
      type: "toolCall",
      id,
      name,
      arguments: parsedArgs.value as ToolCall["arguments"],
      ...(parsedArgs.error ? { argumentsError: parsedArgs.error } : {}),
    };
    toolCalls.push(tc);
  }

  const rawUsage = (data.usage && typeof data.usage === "object" ? data.usage : {}) as Record<string, unknown>;
  const inputTokens = Number(rawUsage.prompt_tokens ?? rawUsage.input_tokens ?? 0) || 0;
  const outputTokens = Number(rawUsage.completion_tokens ?? rawUsage.output_tokens ?? 0) || 0;
  const usage = zeroUsage(inputTokens, outputTokens);

  const stopReason: "stop" | "length" | "toolUse" = toolCalls.length > 0
    ? "toolUse"
    : finishReason === "length"
      ? "length"
      : "stop";

  return { text, thinking, toolCalls, usage, stopReason, responseId };
}

function workersAiModel(id: string, spec?: { name: string; contextWindow: number; maxTokens: number; reasoning: boolean }): Model<"openai-completions"> {
  return {
    id,
    name: spec?.name ?? id,
    api: "openai-completions",
    provider: "workers-ai",
    baseUrl: "workers-ai://binding",
    input: ["text"],
    cost: { ...ZERO_COST },
    reasoning: spec?.reasoning ?? false,
    contextWindow: spec?.contextWindow ?? 128_000,
    maxTokens: spec?.maxTokens ?? 8_192,
  };
}

/**
 * Custom `pi-ai` provider backed directly by Cloudflare's `env.AI` Workers AI binding.
 * Supports modern native tool-calling models (`@cf/openai/gpt-oss-120b`, `@cf/qwen/qwen3-30b-a3b-fp8`, etc.).
 */
export function createWorkersAiProvider(
  ai: WorkersAiBinding,
  extraModelIds: readonly string[] = [],
): Provider<"openai-completions"> {
  const modelsById = new Map<string, Model<"openai-completions">>();
  for (const spec of CURATED_MODELS) {
    if (spec.provider === "workers-ai") {
      modelsById.set(spec.id, workersAiModel(spec.id, spec));
    }
  }
  for (const id of extraModelIds) {
    if (id && !modelsById.has(id)) {
      modelsById.set(id, workersAiModel(id));
    }
  }

  const runStream = (
    model: Model<"openai-completions">,
    context: TranscriptContext,
    options?: StreamOptions | SimpleStreamOptions,
  ): AssistantMessageEventStream => {
    const stream = createAssistantMessageEventStream();
    const startedAt = Date.now();

    void (async () => {
      const partial: AssistantMessage = {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: zeroUsage(),
        stopReason: "stop",
        timestamp: startedAt,
      };
      try {
        if (options?.signal?.aborted) {
          partial.stopReason = "aborted";
          partial.errorMessage = "Request aborted.";
          stream.push({ type: "error", reason: "aborted", error: partial });
          stream.end(partial);
          return;
        }
        stream.push({ type: "start", partial });
        const payload = transcriptToWorkersAiPayload(context, options);
        const raw = await ai.run(model.id, payload, options?.signal ? { signal: options.signal } : undefined);
        const parsed = parseWorkersAiResponse(raw);
        partial.usage = parsed.usage;
        partial.stopReason = parsed.stopReason;
        if (parsed.responseId) partial.responseId = parsed.responseId;

        if (parsed.thinking) {
          const idx = partial.content.length;
          const block: ThinkingContent = { type: "thinking", thinking: "" };
          partial.content.push(block);
          stream.push({ type: "thinking_start", contentIndex: idx, partial });
          block.thinking = parsed.thinking;
          stream.push({ type: "thinking_delta", contentIndex: idx, delta: parsed.thinking, partial });
          stream.push({ type: "thinking_end", contentIndex: idx, content: parsed.thinking, partial });
        }

        if (parsed.text) {
          const idx = partial.content.length;
          const block: TextContent = { type: "text", text: "" };
          partial.content.push(block);
          stream.push({ type: "text_start", contentIndex: idx, partial });
          block.text = parsed.text;
          stream.push({ type: "text_delta", contentIndex: idx, delta: parsed.text, partial });
          stream.push({ type: "text_end", contentIndex: idx, content: parsed.text, partial });
        }

        for (const tc of parsed.toolCalls) {
          const idx = partial.content.length;
          partial.content.push(tc);
          stream.push({ type: "toolcall_start", contentIndex: idx, partial });
          stream.push({ type: "toolcall_delta", contentIndex: idx, delta: JSON.stringify(tc.arguments), partial });
          stream.push({ type: "toolcall_end", contentIndex: idx, toolCall: tc, partial });
        }

        stream.push({ type: "done", reason: parsed.stopReason, message: partial });
        stream.end(partial);
      } catch (err) {
        const aborted = Boolean(options?.signal?.aborted);
        partial.stopReason = aborted ? "aborted" : "error";
        partial.errorMessage = err instanceof Error ? err.message : String(err);
        stream.push({ type: "error", reason: aborted ? "aborted" : "error", error: partial });
        stream.end(partial);
      }
    })();

    return stream;
  };

  const streams: ProviderStreams = {
    stream: (model, context, options) => runStream(model as Model<"openai-completions">, context, options),
    streamSimple: (model, context, options) => runStream(model as Model<"openai-completions">, context, options),
  };

  return createProvider({
    id: "workers-ai",
    name: "Cloudflare Workers AI",
    baseUrl: "workers-ai://binding",
    auth: {
      apiKey: {
        name: "Workers AI Binding",
        resolve: async () => ({ auth: {}, source: "workers-ai-binding" }),
      },
    },
    models: Array.from(modelsById.values()),
    getDefaultModelId: () => DEFAULT_WORKERS_AI_MODEL,
    api: streams,
  });
}

function createOpenAICompatibleProvider(baseUrl: string, modelId: string): Provider<"openai-completions"> {
  const model: Model<"openai-completions"> = {
    id: modelId,
    name: modelId,
    api: "openai-completions",
    provider: "openai-compatible",
    baseUrl,
    input: ["text"],
    cost: { ...ZERO_COST },
    reasoning: false,
    contextWindow: 128_000,
    maxTokens: 16_384,
  };
  return createProvider({
    id: "openai-compatible",
    name: "OpenAI-Compatible Endpoint",
    baseUrl,
    auth: {
      apiKey: {
        name: "OpenAI-Compatible API key",
        resolve: async ({ credential }) => {
          if (!credential?.key) return undefined;
          return {
            auth: { apiKey: credential.key, baseUrl: credential.env?.BASE_URL || baseUrl },
            source: "stored credential",
          };
        },
      },
    },
    models: [model],
    api: {
      stream: (m, ctx, opts) => streamOpenAICompletions(m as Model<"openai-completions">, ctx, opts),
      streamSimple: (m, ctx, opts) => streamSimpleOpenAICompletions(m as Model<"openai-completions">, ctx, opts),
    },
  });
}

/**
 * Wrap a built-in `pi-ai` provider so custom / newly-released model IDs not yet
 * present in `pi-ai`'s static catalog still resolve cleanly on that provider.
 */
function withCustomModelFallback<TApi extends Api>(
  provider: Provider<TApi>,
  requestedModelId: string,
  defaultApi: TApi,
  overrideBaseUrl?: string | null,
): Provider<TApi> {
  const existing = provider.getModels();
  const hasModel = existing.some(m => m.id === requestedModelId);
  if (hasModel && !overrideBaseUrl) return provider;

  const baseModel = existing[0];
  const synthesized: Model<TApi> | null = hasModel
    ? null
    : {
        id: requestedModelId,
        name: requestedModelId,
        api: baseModel?.api ?? defaultApi,
        provider: provider.id,
        baseUrl: overrideBaseUrl || baseModel?.baseUrl || provider.baseUrl || "",
        input: ["text"],
        cost: { ...ZERO_COST },
        reasoning: false,
        contextWindow: 128_000,
        maxTokens: 16_384,
      };

  const models: readonly Model<TApi>[] = [
    ...(overrideBaseUrl
      ? existing.map(m => ({ ...m, baseUrl: overrideBaseUrl }))
      : existing),
    ...(synthesized ? [synthesized] : []),
  ];

  return {
    ...provider,
    baseUrl: overrideBaseUrl || provider.baseUrl,
    getModels: () => models,
    getAllModels: provider.getAllModels
      ? () => [
          ...provider.getAllModels!().map(m => (overrideBaseUrl ? { ...m, baseUrl: overrideBaseUrl } : m)),
          ...(synthesized ? [synthesized] : []),
        ]
      : () => models,
  };
}

export interface BuildCloudAgentModelsOptions {
  readonly accountId: string | null;
  readonly provider: CloudAgentProviderId;
  readonly modelId: string;
  readonly allowByok: boolean;
}

/**
 * Construct a scoped `pi-ai` `Models` registry for a single Cloud Agent execution.
 * Registers only the needed provider(s) and binds an isolated account-scoped BYOK
 * `CredentialStore` when BYOK is selected.
 */
export async function buildCloudAgentModels(
  env: Env,
  opts: BuildCloudAgentModelsOptions,
): Promise<{ models: Models; model: Model<Api> }> {
  const credentials = opts.accountId ? createAccountCredentialStore(env, opts.accountId) : undefined;
  const models = createModels({
    credentials,
    authContext: ISOLATED_AUTH_CONTEXT,
  });

  if (opts.provider === "workers-ai") {
    if (!env.AI) {
      throw new HttpError(503, "workers_ai_unavailable", "Cloudflare Workers AI binding is not configured on this host.");
    }
    const provider = createWorkersAiProvider(env.AI, [opts.modelId]);
    models.setProvider(provider);
    const resolved = models.getModel("workers-ai", opts.modelId);
    if (!resolved) {
      throw new HttpError(400, "model_not_found", `Workers AI model "${opts.modelId}" could not be initialized.`);
    }
    return { models, model: resolved };
  }

  if (!opts.allowByok) {
    throw new HttpError(402, "byok_plan_required", "BYOK provider keys require a Pro or Team plan.");
  }
  if (!opts.accountId) {
    throw new HttpError(401, "account_required", "Sign in to use BYOK provider keys.");
  }

  const stored = await readUnsealedLlmKey(env, opts.accountId, opts.provider);
  if (!stored) {
    throw new HttpError(
      400,
      "byok_key_missing",
      `No API key is saved for provider "${opts.provider}". Add one at /dashboard/cloud-agents.`,
    );
  }

  switch (opts.provider) {
    case "anthropic":
      models.setProvider(withCustomModelFallback(anthropicProvider(), opts.modelId, "anthropic-messages", stored.baseUrl));
      break;
    case "openai":
      models.setProvider(withCustomModelFallback(openaiProvider(), opts.modelId, "openai-responses", stored.baseUrl));
      break;
    case "google":
      models.setProvider(withCustomModelFallback(googleProvider(), opts.modelId, "google-generative-ai", stored.baseUrl));
      break;
    case "openrouter":
      models.setProvider(withCustomModelFallback(openrouterProvider(), opts.modelId, "openai-completions", stored.baseUrl));
      break;
    case "cloudflare-ai-gateway":
      models.setProvider(withCustomModelFallback(cloudflareAIGatewayProvider(), opts.modelId, "openai-completions", stored.baseUrl));
      break;
    case "openai-compatible": {
      if (!stored.baseUrl) {
        throw new HttpError(400, "base_url_required", "Custom OpenAI-compatible providers require a saved https:// base URL.");
      }
      models.setProvider(createOpenAICompatibleProvider(stored.baseUrl, opts.modelId));
      break;
    }
  }

  const resolved = models.getModel(opts.provider, opts.modelId);
  if (!resolved) {
    throw new HttpError(400, "model_not_found", `Model "${opts.modelId}" is not available on provider "${opts.provider}".`);
  }
  return { models, model: resolved };
}
