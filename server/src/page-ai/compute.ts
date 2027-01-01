/**
 * Stateless Page AI Compute execution handlers (`chat`, `decide`, `embed`, `audio`).
 *
 * Routes seamlessly to EITHER:
 * - Cloudflare Workers AI (`env.AI`) with cost-proportional unit metering, OR
 * - Account's encrypted BYOK keys (`account_llm_keys`) via `@earendil-works/pi-ai`
 *   (for `chat`/`decide` across Anthropic, OpenAI, Google, OpenRouter, AI Gateway,
 *   and custom OpenAI-compatible endpoints) and direct HTTPS APIs (for BYOK `embed`,
 *   `audio` on OpenAI / OpenAI-compatible / OpenRouter).
 */
import type { Context, Message, ThinkingLevel, TextContent, ImageContent } from "@earendil-works/pi-ai";
import { readUnsealedLlmKey } from "../cloud-agents/keys";
import { buildCloudAgentModels, parseWorkersAiResponse, workersAiDeltas } from "../cloud-agents/models";
import type { CloudAgentProviderId } from "../cloud-agents/types";
import type { Env } from "../env";
import { HttpError, isPlainObject } from "../http";
import { computeHostedAiUnits, estimateTokensFromChars } from "./pricing";
import type { PageAiTaskKind } from "./types";

const MAX_CHAT_CHARS = 96_000;
const MAX_CHAT_OUTPUT_TOKENS = 4_096;
const MAX_EMBED_TEXTS = 32;
const MAX_EMBED_TEXT_CHARS = 8_192;
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const PROVIDER_TIMEOUT_MS = 55_000;

/**
 * What a call costs, as far as is known. Nothing until a model ran; then its reservation, whatever
 * becomes of the answer (an asker who goes away, output that is not the JSON asked for); then what
 * it used. So no failure after the model ran is free, and one before it is.
 */
export class UsageMeter {
  private charged: number | null = null;
  constructor(readonly reserved: number) {}
  ran(): void { this.charged ??= this.reserved; }
  used(units: number): void { this.charged = units; }
  /** Units to charge, or null where no model ran. */
  get units(): number | null { return this.charged; }
}

export interface PageAiExecutionContext {
  readonly env: Env;
  readonly meter: UsageMeter;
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
  images: number;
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

  const images = messages.reduce((sum, { content }) => sum + (typeof content === "string" ? 0 : content.filter(part => part.type === "image_url").length), 0);
  return { systemPrompt, messages, totalChars, images, maxTokens, temperature, wantsJson, jsonSchema };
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

/** What an image weighs in an estimate: about 1,500 tokens, whatever its file's size. */
const IMAGE_CHARS = 4_800;

/**
 * The units a call may come to, reserved before its model is asked: all of its input, and as much
 * output as it allows (none for BYOK). Refuses a request no model would be asked.
 */
export function preflightUnits(
  provider: CloudAgentProviderId,
  modelId: string,
  task: PageAiTaskKind,
  body: Record<string, unknown>,
): number {
  switch (task) {
    case "embed":
      return computeHostedAiUnits({ provider, modelId, task, inputChars: normalizeEmbedInput(body).totalChars });
    case "audio":
      return computeHostedAiUnits({ provider, modelId, task, audioBytes: Math.ceil(audioInput(body).length * 0.75) });
    case "chat":
    case "decide": {
      const chat = prepareChat(task === "decide" ? decisionPrompt(body).chat : body);
      return computeHostedAiUnits({ provider, modelId, task, inputChars: chat.inputChars + chat.images * IMAGE_CHARS, outputTokens: chat.maxTokens });
    }
  }
}

/** A chat request with the system prompt its model is given. */
function prepareChat(body: Record<string, unknown>) {
  const norm = normalizeChatInput(body);
  const schemaNote = norm.wantsJson
    ? norm.jsonSchema
      ? `\n\nRespond ONLY with valid JSON conforming to this JSON Schema:\n${JSON.stringify(norm.jsonSchema)}`
      : "\n\nRespond ONLY with a single valid JSON object."
    : "";
  const system = `${norm.systemPrompt}${schemaNote}`.trim();
  const thinkingLevel = typeof body.thinkingLevel === "string" && body.thinkingLevel !== "off"
    ? (body.thinkingLevel as ThinkingLevel)
    : undefined;
  return { ...norm, system, thinkingLevel, inputChars: norm.totalChars + system.length - norm.systemPrompt.length };
}

/** Run `work` under the asker's signal and the time one provider call may take. */
async function withDeadline<T>(signal: AbortSignal | undefined, what: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error(`${what} timed out.`)), PROVIDER_TIMEOUT_MS);
  try { return await work(signal ? AbortSignal.any([signal, ac.signal]) : ac.signal); }
  finally { clearTimeout(timer); }
}

/** Ask a Workers AI model. One that was left while it ran has run. */
async function runWorkersAi(ctx: PageAiExecutionContext, input: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
  if (!ctx.env.AI) throw new HttpError(503, "workers_ai_unavailable", "Workers AI is not configured on this host.");
  try {
    const raw = await ctx.env.AI.run(ctx.modelId, input, { signal });
    ctx.meter.ran();
    return raw;
  } catch (err) {
    if (signal.aborted) ctx.meter.ran();
    throw err;
  }
}

/** POST to the OpenAI-compatible API of the account's own key. A redirect is refused: its target was not checked when the key was saved. */
async function postByok<T>(ctx: PageAiExecutionContext, path: string, body: FormData | Record<string, unknown>, what: string, signal: AbortSignal): Promise<T> {
  const stored = await readUnsealedLlmKey(ctx.env, ctx.ownerAccountId, ctx.provider);
  if (!stored) throw new HttpError(400, "byok_key_missing", `No API key saved for provider "${ctx.provider}".`);
  const fallback = ctx.provider === "openrouter" ? "https://openrouter.ai/api/v1" : "https://api.openai.com/v1";
  const base = (stored.baseUrl || fallback).replace(/\/+$/, "");
  const isForm = body instanceof FormData;
  const res = await fetch(`${base.endsWith("/v1") ? base : `${base}/v1`}/${path}`, {
    method: "POST",
    signal,
    redirect: "manual",
    headers: { Authorization: `Bearer ${stored.apiKey}`, ...(isForm ? {} : { "Content-Type": "application/json" }) },
    body: isForm ? body : JSON.stringify(body),
  }).catch((err: unknown) => {
    if (signal.aborted) ctx.meter.ran();
    throw err;
  });
  const data = await res.json<T & { error?: { message?: string } }>().catch(() => null);
  if (!res.ok || !data) throw new HttpError(502, "provider_failed", data?.error?.message || `BYOK ${what} failed (${res.status}).`);
  ctx.meter.ran();
  return data;
}

type ChatResult = PageAiResultEnvelope<{ text: string; thinking?: string; json?: unknown }>;

/**
 * Execute stateless `chat` (text, structured JSON, multimodal vision) on Workers AI or BYOK. With
 * `onDelta` the model streams, and every piece goes there as it comes.
 */
export async function runChatCompute(
  ctx: PageAiExecutionContext,
  body: Record<string, unknown>,
  signal?: AbortSignal,
  onDelta?: (kind: "delta" | "thinking", delta: string) => void,
): Promise<ChatResult> {
  const chat = prepareChat(body);
  return withDeadline(signal, "AI request", async combinedSignal => {
    let text = "";
    let thinking = "";
    let inputTokens = 0;
    let outputTokens = 0;
    const add = (delta: { text?: string; thinking?: string }) => {
      ctx.meter.ran();
      if (delta.thinking) { thinking += delta.thinking; onDelta?.("thinking", delta.thinking); }
      if (delta.text) { text += delta.text; onDelta?.("delta", delta.text); }
    };

    if (ctx.provider === "workers-ai") {
      const raw = await runWorkersAi(ctx, {
        messages: [
          ...(chat.system ? [{ role: "system", content: chat.system }] : []),
          ...chat.messages,
        ],
        max_tokens: chat.maxTokens,
        ...(onDelta ? { stream: true } : {}),
        ...(chat.temperature !== undefined ? { temperature: chat.temperature } : {}),
        ...(chat.wantsJson ? {
          response_format: chat.jsonSchema
            ? { type: "json_schema", json_schema: { name: "response", schema: chat.jsonSchema } }
            : { type: "json_object" },
        } : {}),
      }, combinedSignal);
      if (raw instanceof ReadableStream) {
        for await (const delta of workersAiDeltas(raw as ReadableStream<Uint8Array>, combinedSignal)) {
          add(delta);
          inputTokens = delta.inputTokens || inputTokens;
          outputTokens = delta.outputTokens || outputTokens;
        }
      } else {
        const parsed = parseWorkersAiResponse(raw);
        add(parsed);
        inputTokens = parsed.usage.input;
        outputTokens = parsed.usage.output;
      }
      inputTokens ||= estimateTokensFromChars(chat.inputChars);
      outputTokens ||= estimateTokensFromChars(text.length + thinking.length);
    } else {
      const { models, model } = await buildCloudAgentModels(ctx.env, {
        accountId: ctx.ownerAccountId,
        provider: ctx.provider,
        modelId: ctx.modelId,
        allowByok: ctx.allowByok,
      });
      const options = {
        maxTokens: chat.maxTokens,
        ...(chat.temperature !== undefined ? { temperature: chat.temperature } : {}),
        ...(chat.thinkingLevel ? { reasoning: chat.thinkingLevel } : {}),
        signal: combinedSignal,
      };
      for await (const ev of models.streamSimple(model, toPiAiContext(chat.system, chat.messages), options)) {
        if (ev.type === "text_delta") add({ text: ev.delta });
        else if (ev.type === "thinking_delta") add({ thinking: ev.delta });
        else if (ev.type === "done") {
          inputTokens = ev.message.usage.input;
          outputTokens = ev.message.usage.output;
        } else if (ev.type === "error") {
          if (combinedSignal.aborted) ctx.meter.ran();
          throw new HttpError(502, "provider_failed", ev.error.errorMessage || "BYOK provider returned an error.");
        }
      }
      ctx.meter.ran();
    }

    const unitsCharged = computeHostedAiUnits({
      provider: ctx.provider,
      modelId: ctx.modelId,
      task: "chat",
      inputTokens,
      outputTokens,
      inputChars: chat.inputChars,
      outputChars: text.length + thinking.length,
    });
    ctx.meter.used(unitsCharged);
    const parsedJson = chat.wantsJson ? parseJsonFromModelText(text) : undefined;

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
  });
}

/** What a call answers, over JSON and in the last frame of a stream. */
export const answerOf = ({ payload, ...envelope }: PageAiResultEnvelope): Record<string, unknown> => ({ ...envelope, ...payload });

/**
 * Streaming `chat` over Server-Sent Events (`text/event-stream`): `start`, `thinking`, `delta`, `done`
 * and `error` frames. `onEnd` runs once when the call is over, however it ended, and then
 * `ctx.meter` says what it costs.
 */
export function runChatComputeStream(
  ctx: PageAiExecutionContext,
  body: Record<string, unknown>,
  { signal, onEnd }: { readonly signal?: AbortSignal; readonly onEnd: () => Promise<void> },
): Response {
  const encoder = new TextEncoder();
  const left = new AbortController();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      // Nobody reads a stream that was left, and it takes nothing more
      const send = (event: string, data: unknown) => {
        if (!left.signal.aborted) controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };
      let last: [string, unknown];
      try {
        send("start", { provider: ctx.provider, model: ctx.modelId, isByok: ctx.provider !== "workers-ai" });
        const result = await runChatCompute(ctx, body, signal ? AbortSignal.any([signal, left.signal]) : left.signal,
          (kind, delta) => send(kind, { delta }));
        last = ["done", answerOf(result)];
      } catch (err) {
        last = ["error", {
          code: err instanceof HttpError ? err.code : "stream_failed",
          message: err instanceof Error ? err.message : String(err),
        }];
      }
      await onEnd().catch(err => { console.error("Page AI stream not settled", err); });
      send(...last);
      if (!left.signal.aborted) controller.close();
    },
    cancel() { left.abort(new Error("The reader left.")); },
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

/** The questions a `decide` call asks, and the chat request that asks them. */
function decisionPrompt(body: Record<string, unknown>): { questions: Record<string, DecisionQuestionSpec>; chat: Record<string, unknown> } {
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

  return {
    questions,
    chat: {
      system,
      prompt: userPrompt,
      responseFormat: { type: "json_schema", schema },
      temperature: 0,
      maxTokens: Math.min(1_024, Math.max(256, Object.keys(questions).length * 160)),
    },
  };
}

/** Execute structured `decide` (classification, routing, boolean gate, rubric scoring) on Workers AI or BYOK. */
export async function runDecideCompute(
  ctx: PageAiExecutionContext,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<PageAiResultEnvelope<{ answers: Record<string, unknown>; decision?: unknown }>> {
  const { questions, chat } = decisionPrompt(body);
  const chatResult = await runChatCompute(ctx, chat, signal);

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

function normalizeEmbedInput(body: Record<string, unknown>): { texts: string[]; totalChars: number } {
  const given = body.texts ?? body.input ?? body.text;
  const items: unknown[] = Array.isArray(given) ? given : typeof given === "string" ? [given] : [];
  if (items.length === 0 || items.length > MAX_EMBED_TEXTS) {
    throw new HttpError(400, "invalid_texts", `Provide 1–${MAX_EMBED_TEXTS} strings in \`texts\`.`);
  }
  const texts: string[] = [];
  let totalChars = 0;
  for (const item of items) {
    if (typeof item !== "string" || !item.trim()) throw new HttpError(400, "invalid_texts", "Every item in `texts` must be a non-empty string.");
    if (item.length > MAX_EMBED_TEXT_CHARS) throw new HttpError(413, "text_too_large", `Each text must be at most ${MAX_EMBED_TEXT_CHARS} chars.`);
    texts.push(item);
    totalChars += item.length;
  }
  return { texts, totalChars };
}

/** Execute stateless `embed` (dense vectors for `sqlite-vec` hybrid search) on Workers AI or BYOK. */
export async function runEmbedCompute(
  ctx: PageAiExecutionContext,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<PageAiResultEnvelope<{ dimensions: number; embeddings: number[][] }>> {
  const { texts, totalChars } = normalizeEmbedInput(body);
  return withDeadline(signal, "Embedding request", async combinedSignal => {
    let embeddings: number[][];
    if (ctx.provider === "workers-ai") {
      const raw = await runWorkersAi(ctx, { text: texts }, combinedSignal);
      if (!isPlainObject(raw) || !Array.isArray(raw.data)) {
        throw new HttpError(502, "invalid_embed_output", "Workers AI returned unexpected embeddings output.");
      }
      embeddings = raw.data.map(row => (Array.isArray(row) ? row : isPlainObject(row) && Array.isArray(row.embedding) ? row.embedding : [])) as number[][];
    } else {
      const { data } = await postByok<{ data?: Array<{ embedding?: number[] }> }>(ctx, "embeddings", { model: ctx.modelId, input: texts }, "embeddings", combinedSignal);
      if (!Array.isArray(data)) throw new HttpError(502, "invalid_embed_output", "The provider returned unexpected embeddings output.");
      embeddings = data.map(d => d.embedding ?? []);
    }

    const unitsCharged = computeHostedAiUnits({ provider: ctx.provider, modelId: ctx.modelId, task: "embed", inputChars: totalChars });
    ctx.meter.used(unitsCharged);
    return {
      ok: true,
      task: "embed",
      provider: ctx.provider,
      model: ctx.modelId,
      isByok: ctx.provider !== "workers-ai",
      unitsCharged,
      payload: { dimensions: embeddings[0]?.length ?? 0, embeddings },
    };
  });
}

/** The base64 recording of a transcription request, or ''. */
const audioInput = (body: Record<string, unknown>): string =>
  typeof body.audioBase64 === "string" ? body.audioBase64 : typeof body.audio === "string" ? body.audio : "";

/** Execute stateless `audio` speech-to-text transcription on Workers AI or BYOK. */
export async function runAudioCompute(
  ctx: PageAiExecutionContext,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<PageAiResultEnvelope<{ text: string; language?: string }>> {
  const rawB64 = audioInput(body);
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

  return withDeadline(signal, "Audio transcription", async combinedSignal => {
    let text: string;
    let detectedLanguage = language;
    if (ctx.provider === "workers-ai") {
      const raw = await runWorkersAi(ctx, {
        audio: encodeBase64Bytes(bytes),
        ...(language ? { language } : {}),
        ...(typeof body.prompt === "string" && body.prompt.trim() ? { initial_prompt: body.prompt.trim().slice(0, 500) } : {}),
      }, combinedSignal);
      if (!isPlainObject(raw) || typeof raw.text !== "string") {
        throw new HttpError(502, "invalid_audio_output", "Workers AI returned unexpected transcription output.");
      }
      text = raw.text;
      if (isPlainObject(raw.transcription_info) && typeof raw.transcription_info.language === "string") detectedLanguage = raw.transcription_info.language;
    } else {
      const form = new FormData();
      form.append("file", new Blob([bytes], { type: mimeType }), "audio.webm");
      form.append("model", ctx.modelId);
      if (language) form.append("language", language);
      const data = await postByok<{ text?: string; language?: string }>(ctx, "audio/transcriptions", form, "transcription", combinedSignal);
      if (typeof data.text !== "string") throw new HttpError(502, "invalid_audio_output", "The provider returned unexpected transcription output.");
      text = data.text;
      if (typeof data.language === "string") detectedLanguage = data.language;
    }

    const unitsCharged = computeHostedAiUnits({ provider: ctx.provider, modelId: ctx.modelId, task: "audio", audioBytes: bytes.byteLength });
    ctx.meter.used(unitsCharged);
    return {
      ok: true,
      task: "audio",
      provider: ctx.provider,
      model: ctx.modelId,
      isByok: ctx.provider !== "workers-ai",
      unitsCharged,
      payload: { text, ...(detectedLanguage ? { language: detectedLanguage } : {}) },
    };
  });
}
