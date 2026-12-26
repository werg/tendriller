/**
 * Stateless Page AI Compute execution handlers (`chat`, `decide`, `image`, `embed`, `audio`).
 *
 * Routes seamlessly to EITHER:
 * - Cloudflare Workers AI (`env.AI`) with cost-proportional unit metering, OR
 * - Account's encrypted BYOK keys (`account_llm_keys`) via `@earendil-works/pi-ai`
 *   (for `chat`/`decide` across Anthropic, OpenAI, Google, OpenRouter, AI Gateway,
 *   and custom OpenAI-compatible endpoints) and direct HTTPS APIs (for BYOK `image`,
 *   `embed`, `audio` on OpenAI / OpenAI-compatible / OpenRouter).
 */
import type { Context, Message, ThinkingLevel, TextContent, ImageContent } from "@earendil-works/pi-ai";
import { readUnsealedLlmKey } from "../cloud-agents/keys";
import { buildCloudAgentModels, parseWorkersAiResponse } from "../cloud-agents/models";
import type { CloudAgentProviderId } from "../cloud-agents/types";
import type { Env } from "../env";
import { HttpError, isPlainObject } from "../http";
import { computeHostedAiUnits, estimateTokensFromChars } from "./pricing";
import type { PageAiTaskKind } from "./types";

const MAX_CHAT_CHARS = 96_000;
const MAX_CHAT_OUTPUT_TOKENS = 4_096;
const MAX_EMBED_TEXTS = 32;
const MAX_EMBED_TEXT_CHARS = 8_192;
const MAX_IMAGE_PROMPT_CHARS = 2_000;
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const PROVIDER_TIMEOUT_MS = 55_000;

export interface PageAiExecutionContext {
  readonly env: Env;
  readonly ownerAccountId: string;
  readonly provider: CloudAgentProviderId;
  readonly modelId: string;
  readonly allowByok: boolean;
}

export interface PageAiUsageSummary {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
}

export interface PageAiResultEnvelope<T extends Record<string, unknown> = Record<string, unknown>> {
  readonly ok: true;
  readonly task: PageAiTaskKind;
  readonly provider: CloudAgentProviderId;
  readonly model: string;
  readonly isByok: boolean;
  readonly unitsCharged: number;
  readonly usage?: PageAiUsageSummary;
  readonly payload: T;
}

function decodeBase64Bytes(raw: string): Uint8Array {
  const cleaned = raw.includes(",") && raw.startsWith("data:") ? raw.slice(raw.indexOf(",") + 1) : raw;
  const bin = atob(cleaned.replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function encodeBase64Bytes(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function streamToBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function parseJsonFromModelText(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) throw new HttpError(502, "invalid_json_output", "Model returned empty JSON output.");
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) {
      try { return JSON.parse(fenced[1]!.trim()); } catch { /* fall through */ }
    }
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try { return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)); } catch { /* fall through */ }
    }
    throw new HttpError(502, "invalid_json_output", "Model output could not be parsed as valid JSON.");
  }
}

interface NormalizedChatMessage {
  role: "system" | "user" | "assistant";
  content: string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>;
}

function normalizeChatInput(body: Record<string, unknown>): {
  systemPrompt: string;
  messages: NormalizedChatMessage[];
  totalChars: number;
  maxTokens: number;
  temperature?: number;
  wantsJson: boolean;
  jsonSchema?: Record<string, unknown>;
} {
  let systemPrompt = typeof body.system === "string" ? body.system.trim() : "";
  const rawMessages = Array.isArray(body.messages)
    ? body.messages
    : typeof body.prompt === "string"
      ? [{ role: "user", content: body.prompt }]
      : null;
  if (!rawMessages || rawMessages.length === 0 || rawMessages.length > 64) {
    throw new HttpError(400, "invalid_messages", "Provide a non-empty prompt or messages array (1–64 messages).");
  }

  let totalChars = systemPrompt.length;
  const messages: NormalizedChatMessage[] = [];
  for (const item of rawMessages) {
    if (!isPlainObject(item)) throw new HttpError(400, "invalid_messages", "Each message must be an object.");
    const role = item.role;
    if (role !== "system" && role !== "user" && role !== "assistant") {
      throw new HttpError(400, "invalid_messages", "Message role must be system, user, or assistant.");
    }
    if (typeof item.content === "string") {
      totalChars += item.content.length;
      if (role === "system") {
        systemPrompt = systemPrompt ? `${systemPrompt}\n\n${item.content}` : item.content;
      } else {
        messages.push({ role, content: item.content });
      }
      continue;
    }
    if (Array.isArray(item.content)) {
      const parts: Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> = [];
      for (const part of item.content) {
        if (!isPlainObject(part)) continue;
        if (part.type === "text" && typeof part.text === "string") {
          totalChars += part.text.length;
          parts.push({ type: "text", text: part.text });
        } else if (part.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string") {
          if (part.data.length > 6 * 1024 * 1024) throw new HttpError(413, "image_too_large", "Inline image exceeds 4.5 MB limit.");
          parts.push({ type: "image_url", image_url: { url: `data:${part.mimeType};base64,${part.data}` } });
        } else if (part.type === "image_url" && isPlainObject(part.image_url) && typeof part.image_url.url === "string") {
          const url = part.image_url.url;
          if (!url.startsWith("data:image/")) {
            throw new HttpError(400, "invalid_image_url", "Pass inline data:image/... URLs for multimodal vision inputs.");
          }
          if (url.length > 6 * 1024 * 1024) throw new HttpError(413, "image_too_large", "Inline image exceeds 4.5 MB limit.");
          parts.push({ type: "image_url", image_url: { url } });
        }
      }
      if (parts.length === 0) throw new HttpError(400, "invalid_messages", "Message content array must contain text or image parts.");
      messages.push({ role, content: parts });
      continue;
    }
    throw new HttpError(400, "invalid_messages", "Message content must be a string or content parts array.");
  }

  if (messages.length === 0) {
    throw new HttpError(400, "invalid_messages", "At least one user or assistant message is required.");
  }
  if (totalChars > MAX_CHAT_CHARS) {
    throw new HttpError(413, "prompt_too_large", `Input text exceeds maximum length (${MAX_CHAT_CHARS} chars).`);
  }

  const requestedMax = Number(body.maxTokens ?? body.max_tokens);
  const maxTokens = Number.isFinite(requestedMax) && requestedMax > 0
    ? Math.min(MAX_CHAT_OUTPUT_TOKENS, Math.max(16, Math.floor(requestedMax)))
    : 1_024;
  const rawTemp = body.temperature;
  const temperature = typeof rawTemp === "number" && Number.isFinite(rawTemp) && rawTemp >= 0 && rawTemp <= 2
    ? rawTemp
    : undefined;

  const rf = body.responseFormat ?? body.response_format;
  let wantsJson = body.json === true;
  let jsonSchema: Record<string, unknown> | undefined;
  if (rf === "json" || rf === "json_object") {
    wantsJson = true;
  } else if (isPlainObject(rf)) {
    if (rf.type === "json_object" || rf.type === "json_schema") wantsJson = true;
    if (isPlainObject(rf.schema)) jsonSchema = rf.schema;
    else if (isPlainObject(rf.json_schema) && isPlainObject((rf.json_schema as Record<string, unknown>).schema)) {
      jsonSchema = (rf.json_schema as Record<string, unknown>).schema as Record<string, unknown>;
    }
  }
  if (isPlainObject(body.schema)) {
    wantsJson = true;
    jsonSchema = body.schema;
  }

  return { systemPrompt, messages, totalChars, maxTokens, temperature, wantsJson, jsonSchema };
}

function toPiAiContext(systemPrompt: string, messages: readonly NormalizedChatMessage[]): Context {
  const now = Date.now();
  const piMessages: Message[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      if (typeof m.content === "string") {
        piMessages.push({ role: "user", content: m.content, timestamp: now });
      } else {
        const blocks: (TextContent | ImageContent)[] = [];
        for (const p of m.content) {
          if (p.type === "text") {
            blocks.push({ type: "text", text: p.text });
          } else {
            const match = /^data:([^;]+);base64,(.+)$/.exec(p.image_url.url);
            if (match) blocks.push({ type: "image", mimeType: match[1]!, data: match[2]! });
          }
        }
        piMessages.push({ role: "user", content: blocks, timestamp: now });
      }
    } else if (m.role === "assistant") {
      const text = typeof m.content === "string"
        ? m.content
        : m.content.filter(p => p.type === "text").map(p => (p as { text: string }).text).join("\n");
      piMessages.push({
        role: "assistant",
        content: [{ type: "text", text }],
        api: "openai-completions",
        provider: "openai",
        model: "previous",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: now,
      });
    }
  }
  return {
    ...(systemPrompt ? { systemPrompt } : {}),
    messages: piMessages,
  };
}

/** Estimate pre-flight minimum units needed before invoking a model (prevents starting over-budget calls). */
export function preflightUnits(
  provider: CloudAgentProviderId,
  modelId: string,
  task: PageAiTaskKind,
  body: Record<string, unknown>,
): number {
  if (provider !== "workers-ai") return 0;
  if (task === "image") {
    return computeHostedAiUnits({
      provider,
      modelId,
      task,
      imageWidth: Number(body.width) || 1024,
      imageHeight: Number(body.height) || 1024,
      imageSteps: Number(body.steps ?? body.num_steps) || 4,
    });
  }
  if (task === "embed") {
    const texts = Array.isArray(body.texts) ? body.texts : typeof body.text === "string" ? [body.text] : [];
    const chars = texts.reduce((sum: number, t) => sum + (typeof t === "string" ? t.length : 0), 0);
    return computeHostedAiUnits({ provider, modelId, task, inputChars: chars });
  }
  if (task === "audio") {
    const rawB64 = typeof body.audioBase64 === "string" ? body.audioBase64 : typeof body.audio === "string" ? body.audio : "";
    return computeHostedAiUnits({ provider, modelId, task, audioBytes: Math.ceil(rawB64.length * 0.75) });
  }
  const inputStr = JSON.stringify(body.messages ?? body.prompt ?? body.input ?? "");
  const estOut = Math.min(MAX_CHAT_OUTPUT_TOKENS, Number(body.maxTokens ?? body.max_tokens) || 512);
  return computeHostedAiUnits({
    provider,
    modelId,
    task,
    inputChars: inputStr.length,
    outputTokens: Math.min(estOut, 1_024),
  });
}

/** Execute stateless `chat` (text, structured JSON, multimodal vision) on Workers AI or BYOK. */
export async function runChatCompute(
  ctx: PageAiExecutionContext,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<PageAiResultEnvelope<{ text: string; thinking?: string; json?: unknown }>> {
  const norm = normalizeChatInput(body);
  const schemaNote = norm.wantsJson
    ? norm.jsonSchema
      ? `\n\nRespond ONLY with valid JSON conforming to this JSON Schema:\n${JSON.stringify(norm.jsonSchema)}`
      : "\n\nRespond ONLY with a single valid JSON object."
    : "";
  const effectiveSystem = `${norm.systemPrompt}${schemaNote}`.trim();

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("AI request timed out.")), PROVIDER_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, ac.signal]) : ac.signal;

  try {
    let text = "";
    let thinking = "";
    let inputTokens = 0;
    let outputTokens = 0;

    if (ctx.provider === "workers-ai") {
      if (!ctx.env.AI) throw new HttpError(503, "workers_ai_unavailable", "Workers AI is not configured on this host.");
      const payload: Record<string, unknown> = {
        messages: [
          ...(effectiveSystem ? [{ role: "system", content: effectiveSystem }] : []),
          ...norm.messages,
        ],
        max_tokens: norm.maxTokens,
      };
      if (norm.temperature !== undefined) payload.temperature = norm.temperature;
      if (norm.wantsJson) {
        payload.response_format = norm.jsonSchema
          ? { type: "json_schema", json_schema: { name: "response", schema: norm.jsonSchema } }
          : { type: "json_object" };
      }
      const raw = await ctx.env.AI.run(ctx.modelId, payload, { signal: combinedSignal });
      const parsed = parseWorkersAiResponse(raw);
      text = parsed.text;
      thinking = parsed.thinking;
      inputTokens = parsed.usage.input || estimateTokensFromChars(norm.totalChars + effectiveSystem.length);
      outputTokens = parsed.usage.output || estimateTokensFromChars(text.length + thinking.length);
    } else {
      const { models, model } = await buildCloudAgentModels(ctx.env, {
        accountId: ctx.ownerAccountId,
        provider: ctx.provider,
        modelId: ctx.modelId,
        allowByok: ctx.allowByok,
      });
      const piCtx = toPiAiContext(effectiveSystem, norm.messages);
      const thinkingLevel = typeof body.thinkingLevel === "string" && body.thinkingLevel !== "off"
        ? (body.thinkingLevel as ThinkingLevel)
        : undefined;
      const msg = await models.completeSimple(model, piCtx, {
        maxTokens: norm.maxTokens,
        ...(norm.temperature !== undefined ? { temperature: norm.temperature } : {}),
        ...(thinkingLevel ? { reasoning: thinkingLevel } : {}),
        signal: combinedSignal,
      });
      if (msg.stopReason === "error") {
        throw new HttpError(502, "provider_failed", msg.errorMessage || "BYOK provider returned an error.");
      }
      for (const block of msg.content) {
        if (block.type === "text" && block.text) text += (text ? "\n" : "") + block.text;
        else if (block.type === "thinking" && block.thinking) thinking += (thinking ? "\n" : "") + block.thinking;
      }
      inputTokens = msg.usage.input;
      outputTokens = msg.usage.output;
    }

    const parsedJson = norm.wantsJson ? parseJsonFromModelText(text) : undefined;
    const unitsCharged = computeHostedAiUnits({
      provider: ctx.provider,
      modelId: ctx.modelId,
      task: "chat",
      inputTokens,
      outputTokens,
      inputChars: norm.totalChars + effectiveSystem.length,
      outputChars: text.length + thinking.length,
    });

    return {
      ok: true,
      task: "chat",
      provider: ctx.provider,
      model: ctx.modelId,
      isByok: ctx.provider !== "workers-ai",
      unitsCharged,
      usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
      payload: {
        text,
        ...(thinking ? { thinking } : {}),
        ...(parsedJson !== undefined ? { json: parsedJson } : {}),
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Execute streaming `chat` over Server-Sent Events (`text/event-stream`),
 * emitting `start`, `thinking`, `delta`, `done`, and `error` frames.
 * Calls `onSettle(unitsCharged)` once on completion or `onFail()` on error so
 * the caller reconciles daily & monthly quotas accurately.
 */
export function runChatComputeStream(
  ctx: PageAiExecutionContext,
  body: Record<string, unknown>,
  hooks: {
    signal?: AbortSignal;
    onSettle: (unitsCharged: number) => Promise<void>;
    onFail: () => Promise<void>;
  },
): Response {
  const norm = normalizeChatInput(body);
  const schemaNote = norm.wantsJson
    ? norm.jsonSchema
      ? `\n\nRespond ONLY with valid JSON conforming to this JSON Schema:\n${JSON.stringify(norm.jsonSchema)}`
      : "\n\nRespond ONLY with a single valid JSON object."
    : "";
  const effectiveSystem = `${norm.systemPrompt}${schemaNote}`.trim();
  const encoder = new TextEncoder();
  const sseFrame = (event: string, data: unknown) =>
    encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(new Error("AI stream timed out.")), PROVIDER_TIMEOUT_MS);
      const combinedSignal = hooks.signal ? AbortSignal.any([hooks.signal, ac.signal]) : ac.signal;
      let settled = false;
      try {
        controller.enqueue(sseFrame("start", {
          provider: ctx.provider,
          model: ctx.modelId,
          isByok: ctx.provider !== "workers-ai",
        }));

        let fullText = "";
        let fullThinking = "";
        let inputTokens = 0;
        let outputTokens = 0;

        if (ctx.provider === "workers-ai") {
          if (!ctx.env.AI) throw new HttpError(503, "workers_ai_unavailable", "Workers AI is not configured on this host.");
          const payload: Record<string, unknown> = {
            messages: [
              ...(effectiveSystem ? [{ role: "system", content: effectiveSystem }] : []),
              ...norm.messages,
            ],
            max_tokens: norm.maxTokens,
            stream: true,
          };
          if (norm.temperature !== undefined) payload.temperature = norm.temperature;
          if (norm.wantsJson) {
            payload.response_format = norm.jsonSchema
              ? { type: "json_schema", json_schema: { name: "response", schema: norm.jsonSchema } }
              : { type: "json_object" };
          }
          const raw = await ctx.env.AI.run(ctx.modelId, payload, { signal: combinedSignal });
          if (raw && typeof (raw as ReadableStream).getReader === "function") {
            const reader = (raw as ReadableStream<Uint8Array>).getReader();
            const dec = new TextDecoder();
            let buf = "";
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              buf += dec.decode(value, { stream: true });
              let nl = buf.indexOf("\n");
              while (nl >= 0) {
                const line = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                nl = buf.indexOf("\n");
                if (!line.startsWith("data:")) continue;
                const dataStr = line.slice(5).trim();
                if (!dataStr || dataStr === "[DONE]") continue;
                try {
                  const chunk = JSON.parse(dataStr) as Record<string, unknown>;
                  const choices = Array.isArray(chunk.choices) ? chunk.choices : null;
                  const deltaObj = choices?.[0] && isPlainObject(choices[0]) && isPlainObject((choices[0] as Record<string, unknown>).delta)
                    ? ((choices[0] as Record<string, unknown>).delta as Record<string, unknown>)
                    : null;
                  const textDelta = typeof deltaObj?.content === "string"
                    ? deltaObj.content
                    : typeof chunk.response === "string"
                      ? chunk.response
                      : "";
                  const thinkDelta = typeof deltaObj?.reasoning_content === "string"
                    ? deltaObj.reasoning_content
                    : "";
                  if (thinkDelta) {
                    fullThinking += thinkDelta;
                    controller.enqueue(sseFrame("thinking", { delta: thinkDelta }));
                  }
                  if (textDelta) {
                    fullText += textDelta;
                    controller.enqueue(sseFrame("delta", { delta: textDelta }));
                  }
                  if (isPlainObject(chunk.usage)) {
                    inputTokens = Number(chunk.usage.prompt_tokens ?? chunk.usage.input_tokens ?? inputTokens) || inputTokens;
                    outputTokens = Number(chunk.usage.completion_tokens ?? chunk.usage.output_tokens ?? outputTokens) || outputTokens;
                  }
                } catch { /* ignore malformed chunk */ }
              }
            }
          } else {
            const parsed = parseWorkersAiResponse(raw);
            if (parsed.thinking) {
              fullThinking = parsed.thinking;
              controller.enqueue(sseFrame("thinking", { delta: parsed.thinking }));
            }
            if (parsed.text) {
              fullText = parsed.text;
              controller.enqueue(sseFrame("delta", { delta: parsed.text }));
            }
            inputTokens = parsed.usage.input;
            outputTokens = parsed.usage.output;
          }
          inputTokens = inputTokens || estimateTokensFromChars(norm.totalChars + effectiveSystem.length);
          outputTokens = outputTokens || estimateTokensFromChars(fullText.length + fullThinking.length);
        } else {
          const { models, model } = await buildCloudAgentModels(ctx.env, {
            accountId: ctx.ownerAccountId,
            provider: ctx.provider,
            modelId: ctx.modelId,
            allowByok: ctx.allowByok,
          });
          const piCtx = toPiAiContext(effectiveSystem, norm.messages);
          const thinkingLevel = typeof body.thinkingLevel === "string" && body.thinkingLevel !== "off"
            ? (body.thinkingLevel as ThinkingLevel)
            : undefined;
          const evStream = models.streamSimple(model, piCtx, {
            maxTokens: norm.maxTokens,
            ...(norm.temperature !== undefined ? { temperature: norm.temperature } : {}),
            ...(thinkingLevel ? { reasoning: thinkingLevel } : {}),
            signal: combinedSignal,
          });
          for await (const ev of evStream) {
            if (ev.type === "text_delta" && ev.delta) {
              fullText += ev.delta;
              controller.enqueue(sseFrame("delta", { delta: ev.delta }));
            } else if (ev.type === "thinking_delta" && ev.delta) {
              fullThinking += ev.delta;
              controller.enqueue(sseFrame("thinking", { delta: ev.delta }));
            } else if (ev.type === "done") {
              inputTokens = ev.message.usage.input;
              outputTokens = ev.message.usage.output;
            } else if (ev.type === "error") {
              throw new HttpError(502, "provider_failed", ev.error.errorMessage || "BYOK stream failed.");
            }
          }
        }

        const parsedJson = norm.wantsJson ? parseJsonFromModelText(fullText) : undefined;
        const unitsCharged = computeHostedAiUnits({
          provider: ctx.provider,
          modelId: ctx.modelId,
          task: "chat",
          inputTokens,
          outputTokens,
          inputChars: norm.totalChars + effectiveSystem.length,
          outputChars: fullText.length + fullThinking.length,
        });
        await hooks.onSettle(unitsCharged);
        settled = true;
        controller.enqueue(sseFrame("done", {
          ok: true,
          task: "chat",
          provider: ctx.provider,
          model: ctx.modelId,
          isByok: ctx.provider !== "workers-ai",
          unitsCharged,
          usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
          text: fullText,
          ...(fullThinking ? { thinking: fullThinking } : {}),
          ...(parsedJson !== undefined ? { json: parsedJson } : {}),
        }));
      } catch (err) {
        if (!settled) await hooks.onFail().catch(() => {});
        controller.enqueue(sseFrame("error", {
          code: err instanceof HttpError ? err.code : "stream_failed",
          message: err instanceof Error ? err.message : String(err),
        }));
      } finally {
        clearTimeout(timer);
        controller.close();
      }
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

interface DecisionQuestionSpec {
  type: "choice" | "bool" | "score";
  instructions: string;
  options?: readonly string[] | Record<string, string>;
  min?: number;
  max?: number;
}

function normalizeDecisionQuestions(body: Record<string, unknown>): Record<string, DecisionQuestionSpec> {
  if (isPlainObject(body.questions)) {
    const out: Record<string, DecisionQuestionSpec> = {};
    const keys = Object.keys(body.questions);
    if (keys.length === 0 || keys.length > 16) {
      throw new HttpError(400, "invalid_questions", "Provide 1–16 decision questions.");
    }
    for (const key of keys) {
      const q = body.questions[key];
      if (!isPlainObject(q)) throw new HttpError(400, "invalid_questions", `Question "${key}" must be an object.`);
      const type = q.type === "bool" || q.type === "score" ? q.type : "choice";
      const instructions = typeof q.instructions === "string" && q.instructions.trim()
        ? q.instructions.trim()
        : `Evaluate ${key}`;
      const options = Array.isArray(q.options)
        ? q.options.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        : isPlainObject(q.criteria)
          ? (q.criteria as Record<string, string>)
          : isPlainObject(q.options)
            ? (q.options as Record<string, string>)
            : undefined;
      if (type === "choice" && (!options || (Array.isArray(options) ? options.length < 2 : Object.keys(options).length < 2))) {
        throw new HttpError(400, "invalid_questions", `Choice question "${key}" requires at least 2 options.`);
      }
      out[key] = {
        type,
        instructions,
        ...(options ? { options } : {}),
        ...(typeof q.min === "number" ? { min: q.min } : {}),
        ...(typeof q.max === "number" ? { max: q.max } : {}),
      };
    }
    return out;
  }

  // Single-question shorthand: { question, type: "choice"|"bool"|"score", options }
  const type = body.type === "bool" || body.type === "score" ? body.type : "choice";
  const instructions = typeof body.question === "string" && body.question.trim()
    ? body.question.trim()
    : typeof body.instructions === "string" && body.instructions.trim()
      ? body.instructions.trim()
      : "";
  if (!instructions) {
    throw new HttpError(400, "invalid_questions", "Provide either a `questions` map or `question` + `options`.");
  }
  const options = Array.isArray(body.options)
    ? body.options.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    : isPlainObject(body.options)
      ? (body.options as Record<string, string>)
      : isPlainObject(body.criteria)
        ? (body.criteria as Record<string, string>)
        : undefined;
  if (type === "choice" && (!options || (Array.isArray(options) ? options.length < 2 : Object.keys(options).length < 2))) {
    throw new HttpError(400, "invalid_questions", "Choice decisions require at least 2 options.");
  }
  return {
    decision: {
      type,
      instructions,
      ...(options ? { options } : {}),
      ...(typeof body.min === "number" ? { min: body.min } : {}),
      ...(typeof body.max === "number" ? { max: body.max } : {}),
    },
  };
}

/** Execute structured `decide` (classification, routing, boolean gate, rubric scoring) on Workers AI or BYOK. */
export async function runDecideCompute(
  ctx: PageAiExecutionContext,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<PageAiResultEnvelope<{ answers: Record<string, unknown>; decision?: unknown }>> {
  const questions = normalizeDecisionQuestions(body);
  const inputPayload = body.input ?? body.state ?? body.text;
  if (inputPayload === undefined || inputPayload === null || (typeof inputPayload === "string" && !inputPayload.trim())) {
    throw new HttpError(400, "invalid_input", "Provide `input` (string or JSON object) to evaluate.");
  }

  const questionSchemaProps: Record<string, unknown> = {};
  for (const [key, q] of Object.entries(questions)) {
    if (q.type === "choice") {
      const allowed = Array.isArray(q.options) ? q.options : Object.keys(q.options ?? {});
      questionSchemaProps[key] = {
        type: "object",
        properties: {
          choice: { type: "string", enum: allowed },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          reason: { type: "string" },
        },
        required: ["choice", "confidence"],
      };
    } else if (q.type === "bool") {
      questionSchemaProps[key] = {
        type: "object",
        properties: {
          value: { type: "boolean" },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          reason: { type: "string" },
        },
        required: ["value", "confidence"],
      };
    } else {
      questionSchemaProps[key] = {
        type: "object",
        properties: {
          score: { type: "number", minimum: q.min ?? 0, maximum: q.max ?? 10 },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          reason: { type: "string" },
        },
        required: ["score", "confidence"],
      };
    }
  }

  const schema = {
    type: "object",
    properties: questionSchemaProps,
    required: Object.keys(questions),
    additionalProperties: false,
  };

  const system = [
    "You are a deterministic decision and classification engine.",
    "Evaluate the provided input against every question and return strict JSON matching the schema.",
    "Confidence must be a number between 0 and 1. Keep reason brief (1 short sentence).",
  ].join(" ");

  const userPrompt = JSON.stringify({
    input: inputPayload,
    ...(body.context !== undefined ? { context: body.context } : {}),
    questions,
  }, null, 2);

  const chatResult = await runChatCompute(
    ctx,
    {
      system,
      prompt: userPrompt,
      responseFormat: { type: "json_schema", schema },
      temperature: 0,
      maxTokens: Math.min(1_024, Math.max(256, Object.keys(questions).length * 160)),
    },
    signal,
  );

  const rawAnswers = isPlainObject(chatResult.payload.json) ? chatResult.payload.json : {};
  const validated: Record<string, unknown> = {};
  for (const [key, q] of Object.entries(questions)) {
    const ans = isPlainObject(rawAnswers[key]) ? rawAnswers[key] as Record<string, unknown> : {};
    const confidence = typeof ans.confidence === "number" && Number.isFinite(ans.confidence)
      ? Math.max(0, Math.min(1, ans.confidence))
      : 0.5;
    const reason = typeof ans.reason === "string" ? ans.reason.trim().slice(0, 300) : undefined;
    if (q.type === "choice") {
      const allowed = Array.isArray(q.options) ? q.options : Object.keys(q.options ?? {});
      const choice = typeof ans.choice === "string" && allowed.includes(ans.choice)
        ? ans.choice
        : typeof rawAnswers[key] === "string" && allowed.includes(rawAnswers[key] as string)
          ? (rawAnswers[key] as string)
          : null;
      if (!choice) throw new HttpError(502, "invalid_decision_output", `Model did not return a valid choice for "${key}".`);
      validated[key] = { type: "choice", choice, confidence, ...(reason ? { reason } : {}) };
    } else if (q.type === "bool") {
      const val = typeof ans.value === "boolean"
        ? ans.value
        : typeof rawAnswers[key] === "boolean"
          ? (rawAnswers[key] as boolean)
          : null;
      if (val === null) throw new HttpError(502, "invalid_decision_output", `Model did not return a boolean for "${key}".`);
      validated[key] = { type: "bool", value: val, confidence, ...(reason ? { reason } : {}) };
    } else {
      const rawScore = typeof ans.score === "number" ? ans.score : typeof rawAnswers[key] === "number" ? (rawAnswers[key] as number) : NaN;
      if (!Number.isFinite(rawScore)) throw new HttpError(502, "invalid_decision_output", `Model did not return a numeric score for "${key}".`);
      const min = q.min ?? 0;
      const max = q.max ?? 10;
      validated[key] = { type: "score", score: Math.max(min, Math.min(max, rawScore)), confidence, ...(reason ? { reason } : {}) };
    }
  }

  return {
    ok: true,
    task: "decide",
    provider: ctx.provider,
    model: ctx.modelId,
    isByok: ctx.provider !== "workers-ai",
    unitsCharged: chatResult.unitsCharged,
    usage: chatResult.usage,
    payload: {
      answers: validated,
      ...(Object.keys(validated).length === 1 && validated.decision ? { decision: validated.decision } : {}),
    },
  };
}

/** Execute stateless `image` generation on Workers AI or BYOK OpenAI/OpenAI-compatible. */
export async function runImageCompute(
  ctx: PageAiExecutionContext,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<PageAiResultEnvelope<{ mimeType: string; imageBase64: string; dataUrl: string; width: number; height: number }>> {
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt || prompt.length > MAX_IMAGE_PROMPT_CHARS) {
    throw new HttpError(400, "invalid_prompt", `Provide an image prompt (1–${MAX_IMAGE_PROMPT_CHARS} chars).`);
  }
  const width = Math.max(256, Math.min(1024, Math.round((Number(body.width) || 1024) / 64) * 64));
  const height = Math.max(256, Math.min(1024, Math.round((Number(body.height) || 1024) / 64) * 64));
  const maxSteps = ctx.modelId === "@cf/black-forest-labs/flux-1-schnell" ? 8 : 20;
  const steps = Math.max(1, Math.min(maxSteps, Math.floor(Number(body.steps ?? body.num_steps) || 4)));

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("Image generation timed out.")), PROVIDER_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, ac.signal]) : ac.signal;

  try {
    let imageBase64 = "";
    let mimeType = "image/png";

    if (ctx.provider === "workers-ai") {
      if (!ctx.env.AI) throw new HttpError(503, "workers_ai_unavailable", "Workers AI is not configured on this host.");
      const input: Record<string, unknown> = { prompt, width, height, num_steps: steps };
      if (typeof body.negativePrompt === "string" && body.negativePrompt.trim()) {
        input.negative_prompt = body.negativePrompt.trim().slice(0, 1000);
      }
      if (typeof body.seed === "number" && Number.isSafeInteger(body.seed)) input.seed = body.seed;
      const raw = await ctx.env.AI.run(ctx.modelId, input, { signal: combinedSignal });
      if (raw instanceof Uint8Array) {
        imageBase64 = encodeBase64Bytes(raw);
      } else if (raw instanceof ArrayBuffer) {
        imageBase64 = encodeBase64Bytes(new Uint8Array(raw));
      } else if (raw && typeof (raw as ReadableStream).getReader === "function") {
        imageBase64 = encodeBase64Bytes(await streamToBytes(raw as ReadableStream<Uint8Array>));
      } else if (isPlainObject(raw) && typeof raw.image === "string") {
        imageBase64 = raw.image;
        mimeType = raw.image.startsWith("/9j/") ? "image/jpeg" : "image/png";
      } else {
        throw new HttpError(502, "invalid_image_output", "Workers AI returned an unexpected image format.");
      }
    } else {
      const stored = await readUnsealedLlmKey(ctx.env, ctx.ownerAccountId, ctx.provider);
      if (!stored) throw new HttpError(400, "byok_key_missing", `No API key saved for provider "${ctx.provider}".`);
      const base = (stored.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
      const endpoint = base.endsWith("/v1") ? `${base}/images/generations` : `${base}/v1/images/generations`;
      const res = await fetch(endpoint, {
        method: "POST",
        signal: combinedSignal,
        headers: {
          Authorization: `Bearer ${stored.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: ctx.modelId,
          prompt,
          size: `${width}x${height}`,
          response_format: "b64_json",
        }),
      });
      const data = await res.json<{ data?: Array<{ b64_json?: string }>; error?: { message?: string } }>().catch(() => null);
      if (!res.ok || !data?.data?.[0]?.b64_json) {
        throw new HttpError(502, "provider_failed", data?.error?.message || `BYOK image generation failed (${res.status}).`);
      }
      imageBase64 = data.data[0].b64_json;
    }

    const unitsCharged = computeHostedAiUnits({
      provider: ctx.provider,
      modelId: ctx.modelId,
      task: "image",
      imageWidth: width,
      imageHeight: height,
      imageSteps: steps,
    });

    return {
      ok: true,
      task: "image",
      provider: ctx.provider,
      model: ctx.modelId,
      isByok: ctx.provider !== "workers-ai",
      unitsCharged,
      payload: {
        mimeType,
        imageBase64,
        dataUrl: `data:${mimeType};base64,${imageBase64}`,
        width,
        height,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Execute stateless `embed` (dense vectors for `sqlite-vec` hybrid search) on Workers AI or BYOK. */
export async function runEmbedCompute(
  ctx: PageAiExecutionContext,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<PageAiResultEnvelope<{ dimensions: number; embeddings: number[][] }>> {
  const texts = Array.isArray(body.texts)
    ? body.texts
    : Array.isArray(body.input)
      ? body.input
      : typeof body.text === "string"
        ? [body.text]
        : typeof body.input === "string"
          ? [body.input]
          : null;
  if (!texts || texts.length === 0 || texts.length > MAX_EMBED_TEXTS) {
    throw new HttpError(400, "invalid_texts", `Provide 1–${MAX_EMBED_TEXTS} strings in \`texts\`.`);
  }
  const cleanTexts: string[] = [];
  let totalChars = 0;
  for (const item of texts) {
    if (typeof item !== "string" || !item.trim()) throw new HttpError(400, "invalid_texts", "Every item in `texts` must be a non-empty string.");
    if (item.length > MAX_EMBED_TEXT_CHARS) throw new HttpError(413, "text_too_large", `Each text must be at most ${MAX_EMBED_TEXT_CHARS} chars.`);
    cleanTexts.push(item);
    totalChars += item.length;
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("Embedding request timed out.")), PROVIDER_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, ac.signal]) : ac.signal;

  try {
    let embeddings: number[][] = [];
    if (ctx.provider === "workers-ai") {
      if (!ctx.env.AI) throw new HttpError(503, "workers_ai_unavailable", "Workers AI is not configured on this host.");
      const raw = await ctx.env.AI.run(ctx.modelId, { text: cleanTexts }, { signal: combinedSignal });
      if (isPlainObject(raw) && Array.isArray(raw.data)) {
        embeddings = raw.data.map(row => (Array.isArray(row) ? row : isPlainObject(row) && Array.isArray(row.embedding) ? row.embedding : [])) as number[][];
      } else {
        throw new HttpError(502, "invalid_embed_output", "Workers AI returned unexpected embeddings output.");
      }
    } else {
      const stored = await readUnsealedLlmKey(ctx.env, ctx.ownerAccountId, ctx.provider);
      if (!stored) throw new HttpError(400, "byok_key_missing", `No API key saved for provider "${ctx.provider}".`);
      const defaultBase = ctx.provider === "openrouter" ? "https://openrouter.ai/api/v1" : "https://api.openai.com/v1";
      const base = (stored.baseUrl || defaultBase).replace(/\/+$/, "");
      const endpoint = base.endsWith("/v1") ? `${base}/embeddings` : `${base}/v1/embeddings`;
      const res = await fetch(endpoint, {
        method: "POST",
        signal: combinedSignal,
        headers: {
          Authorization: `Bearer ${stored.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ model: ctx.modelId, input: cleanTexts }),
      });
      const data = await res.json<{ data?: Array<{ embedding?: number[] }>; error?: { message?: string } }>().catch(() => null);
      if (!res.ok || !Array.isArray(data?.data)) {
        throw new HttpError(502, "provider_failed", data?.error?.message || `BYOK embeddings failed (${res.status}).`);
      }
      embeddings = data.data.map(d => d.embedding ?? []);
    }

    const dimensions = embeddings[0]?.length ?? 0;
    const unitsCharged = computeHostedAiUnits({
      provider: ctx.provider,
      modelId: ctx.modelId,
      task: "embed",
      inputChars: totalChars,
    });
    return {
      ok: true,
      task: "embed",
      provider: ctx.provider,
      model: ctx.modelId,
      isByok: ctx.provider !== "workers-ai",
      unitsCharged,
      payload: { dimensions, embeddings },
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Execute stateless `audio` speech-to-text transcription on Workers AI or BYOK. */
export async function runAudioCompute(
  ctx: PageAiExecutionContext,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<PageAiResultEnvelope<{ text: string; language?: string }>> {
  const rawB64 = typeof body.audioBase64 === "string"
    ? body.audioBase64
    : typeof body.audio === "string"
      ? body.audio
      : "";
  if (!rawB64.trim()) {
    throw new HttpError(400, "invalid_audio", "Provide `audioBase64` (base64 or data:audio/... URL).");
  }
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64Bytes(rawB64);
  } catch {
    throw new HttpError(400, "invalid_audio", "Invalid base64 audio payload.");
  }
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_AUDIO_BYTES) {
    throw new HttpError(413, "audio_too_large", `Audio payload must be 1 byte to ${MAX_AUDIO_BYTES / (1024 * 1024)} MB.`);
  }
  const mimeType = typeof body.mimeType === "string" && body.mimeType.startsWith("audio/") ? body.mimeType : "audio/webm";
  const language = typeof body.language === "string" && /^[a-z]{2,5}(?:-[A-Z]{2})?$/u.test(body.language.trim())
    ? body.language.trim()
    : undefined;

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("Audio transcription timed out.")), PROVIDER_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, ac.signal]) : ac.signal;

  try {
    let text = "";
    let detectedLanguage = language;

    if (ctx.provider === "workers-ai") {
      if (!ctx.env.AI) throw new HttpError(503, "workers_ai_unavailable", "Workers AI is not configured on this host.");
      const input: Record<string, unknown> = {
        audio: encodeBase64Bytes(bytes),
        ...(language ? { language } : {}),
        ...(typeof body.prompt === "string" && body.prompt.trim() ? { initial_prompt: body.prompt.trim().slice(0, 500) } : {}),
      };
      const raw = await ctx.env.AI.run(ctx.modelId, input, { signal: combinedSignal });
      if (isPlainObject(raw) && typeof raw.text === "string") {
        text = raw.text;
        if (isPlainObject(raw.transcription_info) && typeof raw.transcription_info.language === "string") {
          detectedLanguage = raw.transcription_info.language;
        }
      } else {
        throw new HttpError(502, "invalid_audio_output", "Workers AI returned unexpected transcription output.");
      }
    } else {
      const stored = await readUnsealedLlmKey(ctx.env, ctx.ownerAccountId, ctx.provider);
      if (!stored) throw new HttpError(400, "byok_key_missing", `No API key saved for provider "${ctx.provider}".`);
      const base = (stored.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
      const endpoint = base.endsWith("/v1") ? `${base}/audio/transcriptions` : `${base}/v1/audio/transcriptions`;
      const form = new FormData();
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      form.append("file", new Blob([copy.buffer], { type: mimeType }), "audio.webm");
      form.append("model", ctx.modelId);
      if (language) form.append("language", language);
      const res = await fetch(endpoint, {
        method: "POST",
        signal: combinedSignal,
        headers: { Authorization: `Bearer ${stored.apiKey}` },
        body: form,
      });
      const data = await res.json<{ text?: string; language?: string; error?: { message?: string } }>().catch(() => null);
      if (!res.ok || typeof data?.text !== "string") {
        throw new HttpError(502, "provider_failed", data?.error?.message || `BYOK transcription failed (${res.status}).`);
      }
      text = data.text;
      if (typeof data.language === "string") detectedLanguage = data.language;
    }

    const unitsCharged = computeHostedAiUnits({
      provider: ctx.provider,
      modelId: ctx.modelId,
      task: "audio",
      audioBytes: bytes.byteLength,
    });
    return {
      ok: true,
      task: "audio",
      provider: ctx.provider,
      model: ctx.modelId,
      isByok: ctx.provider !== "workers-ai",
      unitsCharged,
      payload: { text, ...(detectedLanguage ? { language: detectedLanguage } : {}) },
    };
  } finally {
    clearTimeout(timer);
  }
}
