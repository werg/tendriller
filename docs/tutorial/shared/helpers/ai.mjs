/**
 * Browser-side client helper for opt-in stateless Page AI Compute (`/_tendril/ai/*`).
 *
 * Works with both Hosted Workers AI (Pro/Team shared AI units pool) and the page owner's
 * encrypted BYOK keys (Anthropic, OpenAI, Google, OpenRouter, custom OpenAI-compatible).
 * Always degrades gracefully offline or when Page AI Compute is disabled or in Paranoid mode.
 *
 * @example
 * import { createPageAi } from '@tendriller/kit/helpers/ai';
 * const ai = createPageAi();
 * const cap = await ai.status();
 * if (cap.available) {
 *   const { decision } = await ai.decide({
 *     input: noteText,
 *     question: 'Classify urgency',
 *     options: ['low', 'normal', 'urgent'],
 *   });
 * }
 */

/** @param {Uint8Array} bytes */
function bytesToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

/** @param {string} base */
function normalizeBase(base) {
  if (!base) return './';
  return base.endsWith('/') ? base : `${base}/`;
}

/**
 * Create a lightweight client for this tendril's opt-in Page AI Compute API (`_tendril/ai/*`).
 * @param {{ base?: string, fetch?: typeof globalThis.fetch }} [options]
 */
export function createPageAi(options = {}) {
  const base = normalizeBase(options.base ?? './');
  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);

  /**
   * @param {string} path
   * @param {Record<string, unknown>} body
   * @param {{ signal?: AbortSignal }} [callOpts]
   */
  async function post(path, body, callOpts = {}) {
    const res = await fetcher(`${base}_tendril/ai/${path}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      ...(callOpts.signal ? { signal: callOpts.signal } : {}),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = data?.error?.message || `Page AI ${path} failed (${res.status})`;
      const err = /** @type {Error & { status?: number, code?: string, detail?: unknown }} */ (new Error(msg));
      err.status = res.status;
      err.code = data?.error?.code || 'page_ai_failed';
      err.detail = data?.error;
      throw err;
    }
    return data;
  }

  return {
    /**
     * Check whether Page AI Compute is enabled and permitted for the current visitor.
     * Never throws on network/offline failure — returns `{ available: false, reason: 'offline' }`.
     * @param {{ signal?: AbortSignal }} [callOpts]
     */
    async status(callOpts = {}) {
      try {
        const res = await fetcher(`${base}_tendril/ai`, {
          method: 'GET',
          credentials: 'same-origin',
          ...(callOpts.signal ? { signal: callOpts.signal } : {}),
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data || typeof data !== 'object') {
          return { available: false, reason: data?.error?.code || `http_${res.status}` };
        }
        return data;
      } catch {
        return { available: false, reason: 'offline' };
      }
    },

    /**
     * Run a stateless chat, vision, or structured JSON completion.
     * @param {Record<string, unknown>} input
     * @param {{ signal?: AbortSignal }} [callOpts]
     */
    chat(input, callOpts) {
      return post('chat', input, callOpts);
    },

    /**
     * Stream a chat completion live over Server-Sent Events (`stream: true`).
     * Calls `onEvent({ type: 'start'|'delta'|'thinking'|'done'|'error', ... })` as chunks arrive
     * and resolves with the final `done` payload.
     * @param {Record<string, unknown>} input
     * @param {(event: Record<string, unknown>) => void} [onEvent]
     * @param {{ signal?: AbortSignal }} [callOpts]
     */
    async chatStream(input, onEvent, callOpts = {}) {
      const res = await fetcher(`${base}_tendril/ai/chat`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ ...input, stream: true }),
        ...(callOpts.signal ? { signal: callOpts.signal } : {}),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        const err = /** @type {Error & { status?: number, code?: string }} */ (new Error(data?.error?.message || `Page AI stream failed (${res.status})`));
        err.status = res.status;
        err.code = data?.error?.code || 'page_ai_failed';
        throw err;
      }
      if (!res.body || typeof res.body.getReader !== 'function') {
        return res.json();
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let currentEvent = 'message';
      /** @type {Record<string, unknown> | null} */
      let donePayload = null;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl = buf.indexOf('\n');
        while (nl >= 0) {
          const line = buf.slice(0, nl).trimEnd();
          buf = buf.slice(nl + 1);
          nl = buf.indexOf('\n');
          if (!line) {
            currentEvent = 'message';
            continue;
          }
          if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim();
            continue;
          }
          if (!line.startsWith('data:')) continue;
          const raw = line.slice(5).trim();
          if (!raw) continue;
          let parsed;
          try { parsed = JSON.parse(raw); } catch { continue; }
          const ev = { type: currentEvent, ...parsed };
          if (typeof onEvent === 'function') onEvent(ev);
          if (currentEvent === 'done') donePayload = parsed;
          if (currentEvent === 'error') {
            const err = /** @type {Error & { code?: string }} */ (new Error(parsed.message || 'Page AI stream error'));
            err.code = parsed.code || 'stream_failed';
            throw err;
          }
        }
      }
      return donePayload ?? { ok: true, text: '' };
    },

    /**
     * Run a structured JSON extraction call (`json: true` + optional `schema`).
     * @param {Record<string, unknown>} input
     * @param {{ signal?: AbortSignal }} [callOpts]
     */
    json(input, callOpts) {
      return post('chat', { ...input, json: true }, callOpts);
    },

    /**
     * Run a structured decision / classification model (`choice`, `bool`, or `score`).
     * @param {Record<string, unknown>} input
     * @param {{ signal?: AbortSignal }} [callOpts]
     */
    decide(input, callOpts) {
      return post('decide', input, callOpts);
    },

    /**
     * Generate an image (`imageBase64` + `dataUrl`).
     * @param {{ prompt: string, negativePrompt?: string, width?: number, height?: number, steps?: number, seed?: number, model?: string, provider?: string }} input
     * @param {{ signal?: AbortSignal }} [callOpts]
     */
    image(input, callOpts) {
      return post('image', input, callOpts);
    },

    /**
     * Generate dense vector embeddings (1–32 strings) ready for `sqlite-vec` hybrid search.
     * @param {string | string[]} texts
     * @param {{ model?: string, provider?: string, signal?: AbortSignal }} [opts]
     */
    embed(texts, opts = {}) {
      const list = Array.isArray(texts) ? texts : [texts];
      const { signal, ...rest } = opts;
      return post('embed', { texts: list, ...rest }, { signal });
    },

    /**
     * Transcribe speech audio (`Blob`, `Uint8Array`, or base64/data URL string).
     * @param {Blob | Uint8Array | string} audio
     * @param {{ mimeType?: string, language?: string, prompt?: string, model?: string, provider?: string, signal?: AbortSignal }} [opts]
     */
    async transcribe(audio, opts = {}) {
      const { signal, ...rest } = opts;
      let audioBase64;
      let mimeType = rest.mimeType;
      if (typeof audio === 'string') {
        audioBase64 = audio;
      } else if (audio instanceof Uint8Array) {
        audioBase64 = bytesToBase64(audio);
      } else if (typeof Blob !== 'undefined' && audio instanceof Blob) {
        mimeType = mimeType || audio.type || 'audio/webm';
        audioBase64 = bytesToBase64(new Uint8Array(await audio.arrayBuffer()));
      } else {
        throw new TypeError('transcribe() expects a Blob, Uint8Array, or base64 string.');
      }
      return post('transcribe', { ...rest, audioBase64, ...(mimeType ? { mimeType } : {}) }, { signal });
    },
  };
}
