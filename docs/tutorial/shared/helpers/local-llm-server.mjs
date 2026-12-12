// SPDX-License-Identifier: MIT
/**
 * In-page Virtual OpenAI-Compatible Server (`http://llm.local/v1/*`) for Chronolog OS processes.
 *
 * Bridges `chronolog-virtual-http/v1` requests emitted by deterministic POSIX processes (such as
 * `pi.rs`) to:
 *  1. `webgpu`: Local in-browser WebGPU inference running `onnx-community/LFM3-1.7B-ONNX` (`q4f16`)
 *     via `@huggingface/transformers` inside a dedicated module Web Worker (zero backend compute!).
 *  2. `endpoint`: Any user-configured OpenAI-compatible URL (Ollama `http://127.0.0.1:11434/v1`,
 *     LM Studio, OpenRouter, OpenAI) using credentials that stay strictly private in the user's tab.
 *  3. `demo`: Deterministic zero-GPU tool-calling fallback so browsers without WebGPU and headless
 *     E2E tests can still exercise the full OpenAI `tool_calls` -> POSIX `/mnt` VFS loop.
 */

const DEFAULT_HF_MODEL = 'onnx-community/LFM3-1.7B-ONNX';
const TRANSFORMERS_CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';
const MAX_RESPONSE_BYTES = 32 * 1024;

async function endpointText(response) {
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

const WEBGPU_WORKER_SOURCE = `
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

async function ensureModel(modelId) {
  if (generator && loadedModel === modelId) return generator;
  self.postMessage({ type: 'status', phase: 'loading', detail: 'Importing Transformers.js WebGPU runtime…' });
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
  self.postMessage({ type: 'status', phase: 'ready', detail: modelId + ' ready on WebGPU' });
  return generator;
}

self.onmessage = async ev => {
  const msg = ev.data || {};
  if (msg.type === 'preload') {
    try {
      await ensureModel(msg.modelId || ${JSON.stringify(DEFAULT_HF_MODEL)});
      self.postMessage({ type: 'preloaded', id: msg.id });
    } catch (err) {
      self.postMessage({ type: 'error', id: msg.id, error: err?.message ?? String(err) });
    }
    return;
  }
  if (msg.type === 'chat') {
    try {
      const pipe = await ensureModel(msg.modelId || ${JSON.stringify(DEFAULT_HF_MODEL)});
      const tf = await import(${JSON.stringify(TRANSFORMERS_CDN)});
      const body = msg.body || {};
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const tools = Array.isArray(body.tools) ? body.tools : [];

      let promptInput = messages;
      try {
        if (typeof pipe.tokenizer?.apply_chat_template === 'function') {
          promptInput = pipe.tokenizer.apply_chat_template(messages, {
            ...(tools.length ? { tools } : {}),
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

/** Deterministic zero-GPU responder exercising the full OpenAI tool_calls protocol. */
function runDemoResponder(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const last = messages.at(-1) ?? {};
  const lastUser = [...messages].reverse().find(m => m.role === 'user')?.content ?? '';
  const low = String(lastUser).toLowerCase();

  // If we already got a tool result back, summarize it cleanly!
  if (last.role === 'tool') {
    const toolName = last.name || 'tool';
    const preview = String(last.content ?? '').trim().split('\n').slice(0, 6).join('\n');
    return {
      id: `chatcmpl-demo-${Date.now()}`,
      object: 'chat.completion',
      model: 'demo-local',
      choices: [{
        index: 0,
        finish_reason: 'stop',
        message: {
          role: 'assistant',
          content: `Demo · ${toolName}:\n${preview}`,
        },
      }],
    };
  }

  // Otherwise emit a real OpenAI tool_call based on the prompt!
  let toolCall = null;
  const pathMatch = /(\/(?:mnt\/)?(?:shared|home)\/[^\s"']+)/u.exec(lastUser);
  if (/\b(write|create)\b/u.test(low) && pathMatch) {
    toolCall = {
      id: 'call_demo_write',
      type: 'function',
      function: {
        name: 'write',
        arguments: JSON.stringify({ path: pathMatch[1], content: `Created by pi agent for prompt: ${lastUser}\n` }),
      },
    };
  } else if (/\b(read|summarize|show|cat|inspect)\b/u.test(low)) {
    const target = pathMatch ? pathMatch[1] : '/mnt/shared/notes.txt';
    toolCall = {
      id: 'call_demo_read',
      type: 'function',
      function: { name: 'read', arguments: JSON.stringify({ path: target, limit: 40 }) },
    };
  } else if (/\b(grep|search|find)\b/u.test(low)) {
    const word = lastUser.split(/\s+/u).pop() || 'Oxc';
    toolCall = {
      id: 'call_demo_grep',
      type: 'function',
      function: { name: 'grep', arguments: JSON.stringify({ pattern: word, path: '/mnt/shared' }) },
    };
  } else if (/\b(list|ls|files|dir)\b/u.test(low)) {
    toolCall = {
      id: 'call_demo_ls',
      type: 'function',
      function: { name: 'ls', arguments: JSON.stringify({ path: pathMatch ? pathMatch[1] : '/mnt/shared' }) },
    };
  }

  if (toolCall) {
    return {
      id: `chatcmpl-demo-${Date.now()}`,
      object: 'chat.completion',
      model: 'demo-local',
      choices: [{
        index: 0,
        finish_reason: 'tool_calls',
        message: { role: 'assistant', content: null, tool_calls: [toolCall] },
      }],
    };
  }

  return {
    id: `chatcmpl-demo-${Date.now()}`,
    object: 'chat.completion',
    model: 'demo-local',
    choices: [{
      index: 0,
      finish_reason: 'stop',
      message: {
        role: 'assistant',
        content: `Try “list /mnt/shared” or “create /mnt/shared/hello.txt”. For open-ended prompts, choose WebGPU or Ollama above.`,
      },
    }],
  };
}

export function createLocalLlmServer({
  onStatus = () => {},
  onToken = () => {},
} = {}) {
  const webgpuSupported = typeof navigator !== 'undefined' && Boolean(navigator.gpu);
  const config = {
    mode: webgpuSupported ? 'webgpu' : 'demo',
    hfModelId: DEFAULT_HF_MODEL,
    baseUrl: 'http://127.0.0.1:11434/v1',
    apiKey: '',
    endpointModel: 'qwen2.5-coder:1.5b',
  };
  let status = {
    mode: config.mode,
    webgpuSupported,
    phase: 'idle', // idle | loading | ready | busy | error
    detail: webgpuSupported ? 'Downloads on first prompt' : 'Try “list /mnt/shared” · No GPU needed',
    progress: null,
  };

  let worker = null;
  let workerUrl = null;
  const pending = new Map();

  const emitStatus = patch => {
    status = { ...status, ...patch, mode: config.mode, webgpuSupported };
    onStatus(status);
  };

  const ensureWorker = () => {
    if (worker) return worker;
    const blob = new Blob([WEBGPU_WORKER_SOURCE], { type: 'text/javascript' });
    workerUrl = URL.createObjectURL(blob);
    worker = new Worker(workerUrl, { type: 'module' });
    worker.onmessage = ev => {
      const msg = ev.data || {};
      if (msg.type === 'status') {
        emitStatus({ phase: msg.phase, detail: msg.detail });
      } else if (msg.type === 'progress') {
        const label = msg.file ? `${msg.file.split('/').pop()}` : 'weights';
        emitStatus({
          phase: 'loading',
          progress: msg.progress,
          detail: msg.progress !== null ? `Downloading ${label} (${msg.progress}%)` : `Loading ${label}…`,
        });
      } else if (msg.type === 'token') {
        onToken(msg.text, msg.id);
      } else if (msg.type === 'preloaded') {
        const p = pending.get(msg.id);
        if (p) { pending.delete(msg.id); p.resolve(true); }
      } else if (msg.type === 'result') {
        const p = pending.get(msg.id);
        if (p) { pending.delete(msg.id); p.resolve(msg.response); }
      } else if (msg.type === 'error') {
        emitStatus({ phase: 'error', detail: msg.error });
        const p = pending.get(msg.id);
        if (p) { pending.delete(msg.id); p.reject(new Error(msg.error)); }
      }
    };
    worker.onerror = err => {
      const message = err?.message || 'WebGPU worker crashed';
      emitStatus({ phase: 'error', detail: message });
      for (const [id, p] of pending.entries()) {
        pending.delete(id);
        p.reject(new Error(message));
      }
    };
    return worker;
  };

  const preload = () => {
    if (config.mode !== 'webgpu') return Promise.resolve(true);
    if (!webgpuSupported) return Promise.reject(new Error('WebGPU is not available in this browser'));
    const id = `preload-${crypto.randomUUID().slice(0, 8)}`;
    const w = ensureWorker();
    emitStatus({ phase: 'loading', detail: `Loading ${config.hfModelId} on WebGPU…` });
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      w.postMessage({ type: 'preload', id, modelId: config.hfModelId });
    });
  };

  const handleVirtualHttpRequest = async req => {
    const id = String(req?.id ?? `req-${Date.now()}`);
    const body = req?.body ?? {};
    try {
      if (config.mode === 'demo') {
        emitStatus({ phase: 'busy', detail: 'Running a sandbox tool…' });
        const response = runDemoResponder(body);
        emitStatus({ phase: 'ready', detail: 'Demo responder ready' });
        return { type: 'http_response', id, status: 200, body: JSON.stringify(response) };
      }

      if (config.mode === 'endpoint') {
        const base = config.baseUrl.trim().replace(/\/+$/u, '');
        if (!base) throw new Error('Set an OpenAI-compatible Base URL (e.g. http://127.0.0.1:11434/v1)');
        emitStatus({ phase: 'busy', detail: `POST ${base}/chat/completions…` });
        const headers = { 'content-type': 'application/json' };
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

      // Default: WebGPU LFM3-1.7B in private browser worker
      if (!webgpuSupported) {
        const response = runDemoResponder(body);
        emitStatus({ phase: 'ready', detail: 'No WebGPU · fell back to Demo responder' });
        return { type: 'http_response', id, status: 200, body: JSON.stringify(response) };
      }
      const w = ensureWorker();
      emitStatus({ phase: 'busy', detail: `Generating with ${config.hfModelId} (WebGPU)…` });
      const response = await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        w.postMessage({ type: 'chat', id, modelId: config.hfModelId, body });
      });
      emitStatus({ phase: 'ready', detail: `${config.hfModelId} ready on WebGPU` });
      return { type: 'http_response', id, status: 200, body: JSON.stringify(response) };
    } catch (err) {
      const error = err?.message ?? String(err);
      emitStatus({ phase: 'error', detail: error });
      return { type: 'http_response', id, status: 500, body: '', error };
    }
  };

  return {
    getStatus: () => status,
    getConfig: () => ({ ...config }),
    setConfig(patch) {
      Object.assign(config, patch ?? {});
      emitStatus({
        phase: config.mode === 'demo' ? 'ready' : status.phase,
        detail: config.mode === 'demo'
          ? 'Try “list /mnt/shared” · No GPU needed'
          : config.mode === 'endpoint'
            ? `OpenAI endpoint: ${config.baseUrl}`
            : (webgpuSupported ? `${config.hfModelId} (WebGPU)` : 'WebGPU unavailable in this browser'),
      });
    },
    preload,
    handleVirtualHttpRequest,
    destroy() {
      for (const [id, p] of pending.entries()) {
        pending.delete(id);
        p.reject(new Error('LLM server closed'));
      }
      worker?.terminate();
      worker = null;
      if (workerUrl) { URL.revokeObjectURL(workerUrl); workerUrl = null; }
    },
  };
}
