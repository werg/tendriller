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

export interface PageAiCallOptions {
  readonly signal?: AbortSignal;
}

export interface PageAiFetchInit {
  readonly method?: string;
  readonly credentials?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly signal?: AbortSignal;
}

export type PageAiFetch = (input: string, init?: PageAiFetchInit) => Promise<Response>;

export interface PageAiOptions {
  readonly base?: string;
  readonly fetch?: PageAiFetch;
}

export interface PageAiImageInput {
  readonly prompt: string;
  readonly negativePrompt?: string;
  readonly width?: number;
  readonly height?: number;
  readonly steps?: number;
  readonly seed?: number;
  readonly model?: string;
  readonly provider?: string;
}

export interface PageAiEmbedOptions extends PageAiCallOptions {
  readonly model?: string;
  readonly provider?: string;
}

export interface PageAiTranscribeOptions extends PageAiCallOptions {
  readonly mimeType?: string;
  readonly language?: string;
  readonly prompt?: string;
  readonly model?: string;
  readonly provider?: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function normalizeBase(base: string): string {
  if (!base) return './';
  return base.endsWith('/') ? base : `${base}/`;
}

/** Create a lightweight client for this tendril's opt-in Page AI Compute API (`_tendril/ai/*`). */
export function createPageAi(options: PageAiOptions = {}) {
  const base = normalizeBase(options.base ?? './');
  const fetcher: PageAiFetch = options.fetch ?? (globalThis.fetch.bind(globalThis) as unknown as PageAiFetch);

  async function post(path: string, body: Record<string, unknown>, callOpts: PageAiCallOptions = {}): Promise<Record<string, unknown>> {
    const res = await fetcher(`${base}_tendril/ai/${path}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      ...(callOpts.signal ? { signal: callOpts.signal } : {}),
    });
    const data = (await res.json().catch(() => null)) as { error?: { message?: string; code?: string } } | null;
    if (!res.ok) {
      const msg = data?.error?.message || `Page AI ${path} failed (${res.status})`;
      const err = new Error(msg) as Error & { status?: number; code?: string; detail?: unknown };
      err.status = res.status;
      err.code = data?.error?.code || 'page_ai_failed';
      err.detail = data?.error;
      throw err;
    }
    return data as Record<string, unknown>;
  }

  return {
    /**
     * Check whether Page AI Compute is enabled and permitted for the current visitor.
     * Never throws on network/offline failure — returns `{ available: false, reason: 'offline' }`.
     */
    async status(callOpts: PageAiCallOptions = {}): Promise<Record<string, unknown>> {
      try {
        const res = await fetcher(`${base}_tendril/ai`, {
          method: 'GET',
          credentials: 'same-origin',
          ...(callOpts.signal ? { signal: callOpts.signal } : {}),
        });
        const data = (await res.json().catch(() => null)) as { error?: { code?: string } } | null;
        if (!res.ok || !data || typeof data !== 'object') {
          return { available: false, reason: data?.error?.code || `http_${res.status}` };
        }
        return data as Record<string, unknown>;
      } catch {
        return { available: false, reason: 'offline' };
      }
    },

    /** Run a stateless chat, vision, or structured JSON completion. */
    chat(input: Record<string, unknown>, callOpts?: PageAiCallOptions) {
      return post('chat', input, callOpts);
    },

    /**
     * Stream a chat completion live over Server-Sent Events (`stream: true`).
     * Calls `onEvent({ type: 'start'|'delta'|'thinking'|'done'|'error', ... })` as chunks arrive
     * and resolves with the final `done` payload.
     */
    async chatStream(
      input: Record<string, unknown>,
      onEvent?: (event: Record<string, unknown>) => void,
      callOpts: PageAiCallOptions = {},
    ): Promise<Record<string, unknown>> {
      const res = await fetcher(`${base}_tendril/ai/chat`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ ...input, stream: true }),
        ...(callOpts.signal ? { signal: callOpts.signal } : {}),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: { message?: string; code?: string } } | null;
        const err = new Error(data?.error?.message || `Page AI stream failed (${res.status})`) as Error & { status?: number; code?: string };
        err.status = res.status;
        err.code = data?.error?.code || 'page_ai_failed';
        throw err;
      }
      if (!res.body || typeof res.body.getReader !== 'function') {
        return (await res.json()) as Record<string, unknown>;
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let currentEvent = 'message';
      let donePayload: Record<string, unknown> | null = null;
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
          let parsed: Record<string, unknown>;
          try { parsed = JSON.parse(raw) as Record<string, unknown>; } catch { continue; }
          const ev = { type: currentEvent, ...parsed };
          if (typeof onEvent === 'function') onEvent(ev);
          if (currentEvent === 'done') donePayload = parsed;
          if (currentEvent === 'error') {
            const err = new Error(String(parsed.message || 'Page AI stream error')) as Error & { code?: string };
            err.code = String(parsed.code || 'stream_failed');
            throw err;
          }
        }
      }
      return donePayload ?? { ok: true, text: '' };
    },

    /** Run a structured JSON extraction call (`json: true` + optional `schema`). */
    json(input: Record<string, unknown>, callOpts?: PageAiCallOptions) {
      return post('chat', { ...input, json: true }, callOpts);
    },

    /** Run a structured decision / classification model (`choice`, `bool`, or `score`). */
    decide(input: Record<string, unknown>, callOpts?: PageAiCallOptions) {
      return post('decide', input, callOpts);
    },

    /** Generate an image (`imageBase64` + `dataUrl`). */
    image(input: PageAiImageInput, callOpts?: PageAiCallOptions) {
      return post('image', input as unknown as Record<string, unknown>, callOpts);
    },

    /** Generate dense vector embeddings (1–32 strings) ready for `sqlite-vec` hybrid search. */
    embed(texts: string | readonly string[], opts: PageAiEmbedOptions = {}) {
      const list = Array.isArray(texts) ? [...texts] : [texts];
      const { signal, ...rest } = opts;
      return post('embed', { texts: list, ...rest }, { signal });
    },

    /** Transcribe speech audio (`Blob`, `Uint8Array`, or base64/data URL string). */
    async transcribe(audio: Blob | Uint8Array | string, opts: PageAiTranscribeOptions = {}) {
      const { signal, ...rest } = opts;
      let audioBase64: string;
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
