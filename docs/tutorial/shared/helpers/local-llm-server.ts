// SPDX-License-Identifier: MIT
/**
 * In-page Virtual OpenAI-Compatible Server (`http://llm.local/v1/*`) for Chronolog OS processes.
 *
 * Bridges `chronolog-virtual-http/v1` requests emitted by deterministic POSIX processes (such as
 * `pi.rs`) to:
 *  1. `webgpu`: Local in-browser GPU inference running `onnx-community/LFM3-1.7B-ONNX` (`q4f16`)
 *     via `@huggingface/transformers` inside a dedicated module Web Worker (zero backend compute!).
 *  2. `cpu`: Liquid AI Q4_K_M GGUF via llama.cpp WebAssembly (wllama).
 *  3. `endpoint`: Any user-configured OpenAI-compatible URL (Ollama `http://127.0.0.1:11434/v1`,
 *     LM Studio, OpenRouter, OpenAI) using credentials that stay strictly private in the user's tab.
 * A missing GPU never routes prompts to a network provider.
 */

const DEFAULT_HF_MODEL = 'onnx-community/LFM3-1.7B-ONNX';
const CPU_MODEL = 'https://huggingface.co/LiquidAI/LFM3-1.7B-GGUF/resolve/main/LFM3-1.7B-Q4_K_M.gguf';
const WLLAMA_CDN = 'https://cdn.jsdelivr.net/npm/@wllama/wllama@4.0.0/esm';
const TRANSFORMERS_CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';
const MAX_RESPONSE_BYTES = 32 * 1024;

type NavigatorWithGpu = Navigator & {
  gpu?: {
    requestAdapter(): Promise<{ features?: { has(name: string): boolean } } | null>;
  };
};

async function endpointText(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let output = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return output + decoder.decode();
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw Error('The model response exceeded 32 KiB.');
      output += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
}

const LOCAL_WORKER_SOURCE = `
let generator = null;
let loadedModel = null;

function parseLfmToolCalls(rawText) {
  const calls = [];
  const text = String(rawText ?? '');
  // 1. LFM2/LFM3 pythonic tool call tags: <|tool_call_start|>[read(path="/mnt/shared/notes.txt")]<|tool_call_end|>
  const lfmRe = /<\\|tool_call_start\\|>([\\s\\S]*?)<\\|tool_call_end\\|>/gu;
  let m;
  while ((m = lfmRe.exec(text)) !== null) {
    const inner = m[1].trim();
    try {
      const parsed = JSON.parse(inner);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of list) {
        if (item?.name) {
          calls.push({
            id: 'call_' + calls.length,
            type: 'function',
            function: {
              name: String(item.name),
              arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
            },
          });
        }
      }
      continue;
    } catch {}
    // Parse pythonic calls like read(path="/mnt/shared/notes.txt", limit=40)
    const callRe = /([A-Za-z_][A-Za-z0-9_]*)\\s*\\(([^)]*)\\)/gu;
    let cm;
    while ((cm = callRe.exec(inner)) !== null) {
      const name = cm[1];
      const argsObj = {};
      const kvRe = /([A-Za-z_][A-Za-z0-9_]*)\\s*=\\s*(?:"((?:\\\\.|[^"\\\\])*)"|'((?:\\\\.|[^'\\\\])*)'|(-?\\d+(?:\\.\\d+)?|true|false))/gu;
      let kv;
      while ((kv = kvRe.exec(cm[2])) !== null) {
        if (kv[2] !== undefined) argsObj[kv[1]] = JSON.parse('"' + kv[2] + '"');
        else if (kv[3] !== undefined) argsObj[kv[1]] = kv[3];
        else if (kv[4] === 'true' || kv[4] === 'false') argsObj[kv[1]] = kv[4] === 'true';
        else argsObj[kv[1]] = Number(kv[4]);
      }
      calls.push({
        id: 'call_' + calls.length,
        type: 'function',
        function: { name, arguments: JSON.stringify(argsObj) },
      });
    }
  }
  if (calls.length > 0) return calls;

  // 2. <tool_call>{"name":"read","arguments":{...}}</tool_call>
  const xmlRe = /<tool_call>([\\s\\S]*?)<\\/tool_call>/gu;
  while ((m = xmlRe.exec(text)) !== null) {
    try {
      const obj = JSON.parse(m[1].trim());
      if (obj?.name) {
        calls.push({
          id: 'call_' + calls.length,
          type: 'function',
          function: {
            name: String(obj.name),
            arguments: typeof obj.arguments === 'string' ? obj.arguments : JSON.stringify(obj.arguments ?? {}),
          },
        });
      }
    } catch {}
  }
  return calls;
}

// The ONNX export uses GatherBlockQuantized, unavailable in ORT's WASM build.
// Keep llama.cpp and the GPU runtime lazy and mutually exclusive per worker.
async function loadCpu() {
  self.postMessage({ type: 'status', phase: 'loading', detail: 'Loading LFM3 on CPU · 1.1 GB on first use' });
  const { Wllama } = await import(${JSON.stringify(WLLAMA_CDN + '/index.min.js')});
  const llama = new Wllama({ default: ${JSON.stringify(WLLAMA_CDN + '/wasm/wllama.wasm')} });
  let last = -1;
  await llama.loadModelFromUrl(${JSON.stringify(CPU_MODEL)}, {
    n_ctx: 8192, n_gpu_layers: 0, n_parallel: 1, reasoning: false,
    n_threads: self.crossOriginIsolated ? Math.min(4, Math.max(1, (navigator.hardwareConcurrency || 2) - 1)) : 1,
    progressCallback: ({ loaded, total }) => {
      const progress = total ? Math.floor(100 * loaded / total) : null;
      if (last === progress) return;
      last = progress;
      self.postMessage({ type: 'progress', file: 'LFM3 CPU', progress });
    },
  });
  return llama;
}

async function ensureModel(modelId, mode) {
  if (generator && loadedModel === modelId) return generator;
  if (mode === 'cpu') {
    generator = await loadCpu();
    loadedModel = modelId;
    return generator;
  }
  self.postMessage({ type: 'status', phase: 'loading', detail: 'Importing Transformers.js runtime…' });
  const tf = await import(${JSON.stringify(TRANSFORMERS_CDN)});
  if (tf.env) {
    tf.env.allowLocalModels = false;
    tf.env.useBrowserCache = true;
  }
  self.postMessage({ type: 'status', phase: 'loading', detail: 'Loading ' + modelId + ' (q4f16 WebGPU)…' });
  generator = await tf.pipeline('text-generation', modelId, {
    device: 'webgpu',
    dtype: 'q4f16',
    progress_callback: info => {
      self.postMessage({
        type: 'progress',
        status: info?.status ?? 'loading',
        file: info?.file ?? '',
        progress: typeof info?.progress === 'number' ? Math.round(info.progress) : null,
      });
    },
  });
  loadedModel = modelId;
  return generator;
}

self.onmessage = async ev => {
  const msg = ev.data || {};
  if (msg.type === 'preload') {
    try {
      await ensureModel(msg.modelId || ${JSON.stringify(DEFAULT_HF_MODEL)}, msg.mode);
      self.postMessage({ type: 'preloaded', id: msg.id });
    } catch (err) {
      self.postMessage({ type: 'error', id: msg.id, error: err?.message ?? String(err) });
    }
    return;
  }
  if (msg.type === 'chat') {
    try {
      const pipe = await ensureModel(msg.modelId || ${JSON.stringify(DEFAULT_HF_MODEL)}, msg.mode);
      const body = msg.body || {};
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const tools = Array.isArray(body.tools) ? body.tools : [];

      if (msg.mode === 'cpu') {
        self.postMessage({ type: 'status', phase: 'busy', detail: 'Generating with LFM3 on CPU…' });
        const response = await pipe.createChatCompletion({
          messages, ...(tools.length ? { tools } : {}),
          temperature: typeof body.temperature === 'number' ? body.temperature : 0.2,
          max_tokens: Math.min(512, Number(body.max_tokens) || 384),
          chat_template_kwargs: { enable_thinking: false },
          stream: false,
        });
        // Keep local timings and backend diagnostics out of shared receipts.
        self.postMessage({ type: 'result', id: msg.id, response: {
          id: 'chatcmpl-' + msg.id, object: 'chat.completion', model: 'lfm3-1.7b', choices: response.choices,
        } });
        return;
      }
      const tf = await import(${JSON.stringify(TRANSFORMERS_CDN)});
      let promptInput = messages;
      try {
        if (typeof pipe.tokenizer?.apply_chat_template === 'function') {
          promptInput = pipe.tokenizer.apply_chat_template(messages, {
            ...(tools.length ? { tools } : {}),
            enable_thinking: false,
            tokenize: false,
            add_generation_prompt: true,
          });
        }
      } catch {
        // Fallback: embed concise tool instructions into system prompt if template lacks tools support.
        if (tools.length && messages.length) {
          const toolNote = '\\nTo call a tool, output <tool_call>{"name":"<tool>","arguments":{...}}</tool_call>.';
          promptInput = messages.map((m, idx) => idx === 0 && m.role === 'system'
            ? { ...m, content: String(m.content || '') + toolNote }
            : m);
        }
      }

      let generated = '';
      const streamer = tf.TextStreamer ? new tf.TextStreamer(pipe.tokenizer, {
        skip_prompt: true,
        skip_special_tokens: false,
        callback_function: chunk => {
          generated += chunk;
          self.postMessage({ type: 'token', id: msg.id, text: chunk });
        },
      }) : undefined;

      const out = await pipe(promptInput, {
        max_new_tokens: Math.min(512, Number(body.max_tokens) || 384),
        temperature: typeof body.temperature === 'number' ? body.temperature : 0.2,
        do_sample: (typeof body.temperature === 'number' ? body.temperature : 0.2) > 0,
        return_full_text: false,
        ...(streamer ? { streamer } : {}),
      });

      if (!generated) {
        const first = Array.isArray(out) ? out[0]?.generated_text : out?.generated_text;
        if (typeof first === 'string') generated = first;
        else if (Array.isArray(first)) generated = String(first.at(-1)?.content ?? '');
      }

      const cleaned = generated.replace(/<\\|im_end\\|>|<\\|endoftext\\|>/gu, '').trim();
      const toolCalls = parseLfmToolCalls(cleaned);
      const visibleContent = toolCalls.length > 0
        ? cleaned
          .replace(/<\\|tool_call_start\\|>[\\s\\S]*?<\\|tool_call_end\\|>/gu, '')
          .replace(/<tool_call>[\\s\\S]*?<\\/tool_call>/gu, '')
          .trim()
        : cleaned;

      const openaiResponse = {
        id: 'chatcmpl-' + msg.id,
        object: 'chat.completion',
        model: msg.modelId || ${JSON.stringify(DEFAULT_HF_MODEL)},
        choices: [{
          index: 0,
          finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
          message: {
            role: 'assistant',
            content: visibleContent || (toolCalls.length > 0 ? null : ''),
            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          },
        }],
      };
      self.postMessage({ type: 'result', id: msg.id, response: openaiResponse });
    } catch (err) {
      self.postMessage({ type: 'error', id: msg.id, error: err?.message ?? String(err) });
    }
  }
};
`;

/** How the server answers: `mode` is `webgpu`, `cpu` or `endpoint`. */
export interface LlmConfig {
  mode: string;
  hfModelId: string;
  baseUrl: string;
  apiKey: string;
  endpointModel: string;
}

/** `progress` is a download's percentage, null when unknown. */
export interface LlmStatus {
  mode: string;
  webgpuSupported: boolean;
  phase: 'idle' | 'loading' | 'ready' | 'busy' | 'error';
  detail: string;
  progress: number | null;
}

/** What the model worker posts; the fields beside `type` depend on it. */
interface WorkerMessage {
  type?: string;
  id: string;
  phase: LlmStatus['phase'];
  detail: string;
  file?: string;
  progress: number | null;
  text: string;
  response: unknown;
  error: string;
}

export interface LlmSummary {
  text: string;
  needsSetup: boolean;
  nextStep: string;
}

export interface CreateLocalLlmServerOptions {
  onStatus?: (status: LlmStatus) => unknown;
  onToken?: (text: string, requestId: string) => unknown;
}

export interface VirtualHttpRequest {
  id?: unknown;
  body?: unknown;
}

export interface VirtualHttpResponse {
  type: 'http_response';
  id: string;
  status: number;
  body: string;
  error?: string;
}

export interface LocalLlmServer {
  getStatus: () => LlmStatus;
  getConfig: () => LlmConfig;
  setConfig: (patch?: Partial<LlmConfig> | null) => void;
  preload: () => Promise<boolean>;
  handleVirtualHttpRequest: (req: VirtualHttpRequest | null | undefined) => Promise<VirtualHttpResponse>;
  destroy: () => void;
}

/**
 * The Pi window's one-line status and whether it needs setup, from the server's status and config.
 * `text` is "<model> · <state>" ("LFM3-1.7B · ready", "qwen2.5-coder:1.5b · needs setup"); when
 * `needsSetup`, `nextStep` says in plain words what to do. Only a failure or an endpoint without a
 * URL needs setup: a local model that is not loaded yet loads on the first prompt.
 */
export function llmSummary(status: Partial<LlmStatus> = {}, config: Partial<LlmConfig> = {}): LlmSummary {
  const endpoint = (config.mode ?? status.mode) === 'endpoint';
  const base = String(config.baseUrl ?? '').trim();
  const name = endpoint ? String(config.endpointModel ?? '').trim() || 'Endpoint' : 'LFM3-1.7B';
  const where = endpoint ? (base.replace(/^https?:\/\//u, '').replace(/\/v1\/?$/u, '') || 'no URL') : status.mode === 'cpu' ? 'CPU' : 'WebGPU';
  const detail = String(status.detail ?? '').trim();
  if (endpoint && !base) return { text: `${name} · needs setup`, needsSetup: true, nextStep: 'Enter the URL of an Ollama or OpenAI-compatible server, or pick LFM3-1.7B to run in this browser.' };
  if (status.phase === 'error') return {
    text: `${name} · needs setup`, needsSetup: true,
    nextStep: endpoint
      ? `Pi could not use ${base}${detail ? ` (${detail})` : ''}. Check the URL, model and token, or pick LFM3-1.7B to run in this browser.`
      : `The model did not load${detail ? ` (${detail})` : ''}. Try LFM3-1.7B (CPU), or connect an Ollama / OpenAI-compatible URL.`,
  };
  const state = status.phase === 'ready' ? 'ready'
    : status.phase === 'busy' ? 'thinking…'
      : status.phase === 'loading' ? (Number.isFinite(status.progress) ? `loading ${status.progress}%` : 'loading…')
        : endpoint ? 'via ' + where : 'loads on first prompt';
  return { text: `${name} · ${endpoint || status.phase !== 'idle' ? state : `${where} · ${state}`}`, needsSetup: false, nextStep: '' };
}

export function createLocalLlmServer({
  onStatus = () => {},
  onToken = () => {},
}: CreateLocalLlmServerOptions = {}): LocalLlmServer {
  const nav = globalThis.navigator as NavigatorWithGpu | undefined;
  let webgpuSupported = typeof nav?.gpu?.requestAdapter === 'function';
  const label = (): string => config.mode === 'cpu' ? 'CPU' : 'WebGPU';
  const hint = (): string => label() + ' · First download 1.1 GB';
  const displayName = (): string => config.mode === 'cpu' ? 'LFM3-1.7B' : config.hfModelId;
  const config: LlmConfig = {
    mode: webgpuSupported ? 'webgpu' : 'cpu',
    hfModelId: DEFAULT_HF_MODEL,
    baseUrl: 'http://127.0.0.1:11434/v1',
    apiKey: '',
    endpointModel: 'qwen2.5-coder:1.5b',
  };
  let status: LlmStatus = {
    mode: config.mode,
    webgpuSupported,
    phase: 'idle',
    detail: hint(),
    progress: null,
  };

  let worker: Worker | null = null;
  let workerUrl: string | null = null;
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();

  const emitStatus = (patch: Partial<LlmStatus>): void => {
    status = { ...status, ...patch, mode: config.mode, webgpuSupported };
    onStatus(status);
  };

  function releaseWorker(): void {
    worker?.terminate();
    worker = null;
    if (workerUrl) { URL.revokeObjectURL(workerUrl); workerUrl = null; }
  }

  let checkedGpu = false;
  let closed = false;
  const localWorker = async (): Promise<Worker> => {
    if (config.mode === 'webgpu' && !checkedGpu) {
      let adapter: { features?: { has(name: string): boolean } } | null | undefined = undefined;
      try { adapter = await nav?.gpu?.requestAdapter(); } catch {}
      webgpuSupported = Boolean(adapter?.features?.has('shader-f16'));
      checkedGpu = true;
      if (!webgpuSupported && config.mode === 'webgpu') {
        config.mode = 'cpu';
        emitStatus({ phase: 'loading', detail: hint() });
      }
    }
    if (closed) throw Error('LLM server closed');
    if (!['webgpu', 'cpu'].includes(config.mode)) throw Error('Choose a local model.');

    if (worker) return worker;
    const blob = new Blob([LOCAL_WORKER_SOURCE], { type: 'text/javascript' });
    workerUrl = URL.createObjectURL(blob);
    worker = new Worker(workerUrl, { type: 'module' });
    worker.onmessage = (ev: MessageEvent<WorkerMessage>) => {
      const msg = ev.data || ({} as WorkerMessage);
      if (msg.type === 'status') {
        emitStatus({ phase: msg.phase, detail: msg.detail });
      } else if (msg.type === 'progress') {
        const fileLabel = msg.file ? `${msg.file.split('/').pop()}` : 'weights';
        emitStatus({
          phase: 'loading',
          progress: msg.progress,
          detail: msg.progress !== null ? `Downloading ${fileLabel} (${msg.progress}%)` : `Loading ${fileLabel}…`,
        });
      } else if (msg.type === 'token') {
        onToken(msg.text, msg.id);
      } else if (msg.type === 'preloaded') {
        const p = pending.get(msg.id);
        if (p) {
          pending.delete(msg.id);
          emitStatus({ phase: 'ready', detail: `${displayName()} ready on ${label()}` });
          p.resolve(true);
        }
      } else if (msg.type === 'result') {
        const p = pending.get(msg.id);
        if (p) { pending.delete(msg.id); p.resolve(msg.response); }
      } else if (msg.type === 'error') {
        emitStatus({ phase: 'error', detail: msg.error });
        const p = pending.get(msg.id);
        if (p) { pending.delete(msg.id); p.reject(new Error(msg.error)); }
      }
    };
    worker.onerror = (err: ErrorEvent) => {
      releaseWorker();
      const message = err?.message || 'Local model worker crashed';
      emitStatus({ phase: 'error', detail: message });
      for (const [id, p] of pending.entries()) {
        pending.delete(id);
        p.reject(new Error(message));
      }
    };
    return worker;
  };

  let loading: Promise<boolean> | null | undefined = undefined;
  const preload = (): Promise<boolean> => {
    loading ??= load().finally(() => { loading = null; });
    return loading;
  };
  const load = async (): Promise<boolean> => {
    if (config.mode === 'endpoint') return true;
    emitStatus({ phase: 'loading', detail: hint() });
    const id = `preload-${crypto.randomUUID().slice(0, 8)}`;
    try {
      const w = await localWorker();
      await new Promise<unknown>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        w.postMessage({ type: 'preload', id, mode: config.mode, modelId: config.hfModelId });
      });
      return true;
    } catch (error) {
      pending.delete(id);
      emitStatus({ phase: 'error', detail: (error as Error).message });
      throw error;
    }
  };

  /** Answer a process's chat-completions request. Its body is the request's JSON object. */
  const handleVirtualHttpRequest = async (req: VirtualHttpRequest | null | undefined): Promise<VirtualHttpResponse> => {
    const id = String(req?.id ?? `req-${Date.now()}`);
    const body = (req?.body ?? {}) as { model?: string };
    try {
      if (config.mode === 'endpoint') {
        const base = config.baseUrl.trim().replace(/\/+$/u, '');
        if (!base) throw new Error('Set an OpenAI-compatible Base URL (e.g. http://127.0.0.1:11434/v1)');
        emitStatus({ phase: 'busy', detail: `POST ${base}/chat/completions…` });
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (config.apiKey.trim()) headers.authorization = `Bearer ${config.apiKey.trim()}`;
        const reqPayload = { ...body, model: config.endpointModel.trim() || body.model || 'lfm3-1.7b' };
        const res = await fetch(`${base}/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify(reqPayload),
          credentials: 'omit',
          redirect: 'error',
          signal: AbortSignal.timeout(90_000),
        });
        const text = await endpointText(res);
        emitStatus({ phase: res.ok ? 'ready' : 'error', detail: res.ok ? `Endpoint ready (${res.status})` : `Endpoint HTTP ${res.status}` });
        return { type: 'http_response', id, status: res.status, body: text };
      }

      // A prompt can arrive while the user-initiated download is still running.
      if (loading) await loading;
      emitStatus({ phase: 'busy', detail: 'Preparing local model…' });
      const w = await localWorker();
      emitStatus({ phase: 'busy', detail: `Generating with ${displayName()} (${label()})…` });
      const response = await new Promise<unknown>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        w.postMessage({ type: 'chat', id, mode: config.mode, modelId: config.hfModelId, body });
      });
      emitStatus({ phase: 'ready', detail: `${displayName()} ready on ${label()}` });
      return { type: 'http_response', id, status: 200, body: JSON.stringify(response) };
    } catch (err) {
      pending.delete(id);
      const error = (err as Partial<Error> | null | undefined)?.message ?? String(err);
      emitStatus({ phase: 'error', detail: error });
      return { type: 'http_response', id, status: 500, body: '', error };
    }
  };

  return {
    getStatus: () => status,
    getConfig: () => ({ ...config }),
    setConfig(patch?: Partial<LlmConfig> | null): void {
      if (pending.size || ['loading', 'busy'].includes(status.phase)) throw Error('Wait for the current model request.');
      if (patch?.mode === 'webgpu' && !webgpuSupported) patch = { ...patch, mode: 'cpu' };
      if ((patch?.mode !== undefined && patch.mode !== config.mode)
          || (patch?.hfModelId && patch.hfModelId !== config.hfModelId)) releaseWorker();
      Object.assign(config, patch ?? {});
      emitStatus({ phase: 'idle', progress: null, detail: config.mode === 'endpoint' ? 'Using configured endpoint' : hint() });
    },
    preload,
    handleVirtualHttpRequest,
    destroy(): void {
      for (const [id, p] of pending.entries()) {
        pending.delete(id);
        p.reject(new Error('LLM server closed'));
      }
      closed = true;
      releaseWorker();
    },
  };
}
