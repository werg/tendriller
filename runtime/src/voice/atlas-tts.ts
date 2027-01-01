import { RUNTIME_FEATURES } from "../../resources.ts";

export interface StreamingTtsChunkStream extends AsyncIterable<Float32Array> {
  readonly done: Promise<unknown>;
}

/** Shared streaming synthesis engine contract implemented by both PhononTTS and AtlasTTS. */
export interface StreamingTtsEngine {
  readonly sampleRate: number;
  stream(text: string, options?: { signal?: AbortSignal }): StreamingTtsChunkStream;
  dispose(): void;
}

export interface AtlasTtsLoadOptions {
  /** Base URL of the runtime assets directory (where `voice-atlas-tts-worker.js` and `tts/atlas-tts.wasm` live). */
  runtimeBase: string;
  /** Base URL of the page/origin (where `_tendril/assets/<sha256>/...` live). */
  pageBase?: string;
  /** Allow SHA-256-verified fallback fetch from pinned Hugging Face commit URL if host R2 lacks the asset. */
  allowRemoteFallback?: boolean;
  onProgress?: (progress: { loaded: number; total: number; cached: boolean }) => void;
  signal?: AbortSignal;
}

interface ActiveStream {
  push(pcm: Float32Array): void;
  finish(): void;
  fail(err: Error): void;
}

type WorkerReply =
  | { type: "progress"; id: number; loaded: number; total: number; cached: boolean }
  | { type: "ready"; id: number; sampleRate: number }
  | { type: "chunk"; id: number; pcm: Float32Array }
  | { type: "done"; id: number }
  | { type: "cancelled"; id: number }
  | { type: "error"; id: number; message: string };

/**
 * Ultra-fast CPU WebAssembly English TTS engine (`devpatel19/atlas-tts`, Apache-2.0).
 * ~9.5 MB total download (~4.8 MB compressed), 24 kHz mono streaming, zero WebGPU/ONNX dependency.
 */
export class AtlasTTS implements StreamingTtsEngine {
  readonly sampleRate: number;
  #worker: Worker;
  #nextId = 1;
  #streams = new Map<number, ActiveStream>();
  #disposed = false;

  private constructor(worker: Worker, sampleRate: number) {
    this.#worker = worker;
    this.sampleRate = sampleRate;
  }

  static async load(options: AtlasTtsLoadOptions): Promise<AtlasTTS> {
    if (typeof Worker === "undefined" || typeof WebAssembly === "undefined") {
      throw new Error("Fast voice requires WebAssembly and Web Workers");
    }
    const pinned = RUNTIME_FEATURES.atlasTts;
    const runtimeBaseUrl = new URL(options.runtimeBase, location.href);
    const pageBaseUrl = new URL(options.pageBase ?? location.href, location.href);
    const workerUrl = new URL("voice-atlas-tts-worker.js", runtimeBaseUrl).href;
    const wasmUrl = new URL(pinned.wasm.path, runtimeBaseUrl).href;
    const weightsUrl = new URL(pinned.weights.url, pageBaseUrl).href;
    const frontUrl = new URL(pinned.front.url, pageBaseUrl).href;
    const allowFallback = options.allowRemoteFallback !== false;

    const worker = new Worker(workerUrl);
    const initId = 0;

    return await new Promise<AtlasTTS>((resolve, reject) => {
      let settled = false;
      const cleanupInit = () => {
        options.signal?.removeEventListener("abort", onAbort);
      };
      const failInit = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanupInit();
        try { worker.terminate(); } catch { /* ignore */ }
        reject(err);
      };
      const onAbort = () => failInit(new DOMException("Fast voice load cancelled", "AbortError"));
      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });

      const instanceStreams = new Map<number, ActiveStream>();
      let instance: AtlasTTS | null = null;

      worker.onerror = (ev) => {
        const err = new Error(ev.message || "Fast voice worker crashed");
        if (!settled) {
          failInit(err);
        } else {
          for (const [, s] of instanceStreams) s.fail(err);
          instanceStreams.clear();
          // A crashed worker answers nothing; later streams fail at once instead of timing out.
          instance?.dispose();
        }
      };

      worker.onmessage = (ev: MessageEvent<WorkerReply>) => {
        const msg = ev.data;
        if (!msg || typeof msg !== "object") return;
        if (!settled && msg.id === initId) {
          if (msg.type === "progress") {
            options.onProgress?.({ loaded: msg.loaded, total: msg.total, cached: msg.cached });
          } else if (msg.type === "ready") {
            settled = true;
            cleanupInit();
            const engine = new AtlasTTS(worker, msg.sampleRate || 24000);
            engine.#streams = instanceStreams;
            instance = engine;
            resolve(engine);
          } else if (msg.type === "error") {
            failInit(new Error(msg.message || "Fast voice initialization failed"));
          }
          return;
        }
        const stream = instanceStreams.get(msg.id);
        if (!stream) return;
        if (msg.type === "chunk") {
          stream.push(msg.pcm);
        } else if (msg.type === "done" || msg.type === "cancelled") {
          instanceStreams.delete(msg.id);
          stream.finish();
        } else if (msg.type === "error") {
          instanceStreams.delete(msg.id);
          stream.fail(new Error(msg.message || "Fast voice synthesis failed"));
        }
      };

      worker.postMessage({
        type: "init",
        id: initId,
        config: {
          wasmUrl,
          wasmSha256: pinned.wasm.sha256,
          wasmSize: pinned.wasm.size,
          weightsUrl,
          weightsFallbackUrl: allowFallback ? pinned.weights.source : null,
          weightsSha256: pinned.weights.sha256,
          weightsSize: pinned.weights.size,
          frontUrl,
          frontFallbackUrl: allowFallback ? pinned.front.source : null,
          frontSha256: pinned.front.sha256,
          frontSize: pinned.front.size,
        },
      });
    });
  }

  stream(text: string, options?: { signal?: AbortSignal }): StreamingTtsChunkStream {
    const id = this.#nextId++;
    const chunks: Float32Array[] = [];
    let closed = false;
    let failure: Error | null = null;
    let wake: (() => void) | null = null;
    let resolveDone!: () => void;
    let rejectDone!: (err: Error) => void;
    const done = new Promise<void>((res, rej) => { resolveDone = res; rejectDone = rej; });
    // Prevent unhandled rejection when caller awaits iterator instead of `stream.done`.
    done.catch(() => {});

    const notify = () => { const w = wake; wake = null; w?.(); };
    const signal = options?.signal;

    const finish = () => {
      if (closed) return;
      closed = true;
      signal?.removeEventListener("abort", onAbort);
      notify();
      resolveDone();
    };
    const fail = (err: Error) => {
      if (closed) return;
      closed = true;
      failure = err;
      signal?.removeEventListener("abort", onAbort);
      notify();
      rejectDone(err);
    };
    const onAbort = () => {
      if (closed) return;
      try { if (!this.#disposed) this.#worker.postMessage({ type: "cancel", id }); } catch { /* ignore */ }
      this.#streams.delete(id);
      fail(new DOMException("Speech stopped", "AbortError"));
    };

    if (this.#disposed) {
      fail(new Error("Fast voice engine is disposed"));
    } else if (signal?.aborted) {
      fail(new DOMException("Speech stopped", "AbortError"));
    } else {
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#streams.set(id, {
        push(pcm) {
          if (closed) return;
          chunks.push(pcm);
          notify();
        },
        finish,
        fail,
      });
      this.#worker.postMessage({ type: "synthesize", id, text });
    }

    const iterator: AsyncIterator<Float32Array> = {
      next: async (): Promise<IteratorResult<Float32Array>> => {
        for (;;) {
          if (chunks.length > 0) return { done: false, value: chunks.shift()! };
          if (failure) throw failure;
          if (closed) return { done: true, value: undefined };
          await new Promise<void>(r => { wake = r; });
        }
      },
      return: async (): Promise<IteratorResult<Float32Array>> => {
        if (!closed) onAbort();
        return { done: true, value: undefined };
      },
    };

    return {
      done,
      [Symbol.asyncIterator]: () => iterator,
    };
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const [, s] of this.#streams) s.fail(new DOMException("Speech stopped", "AbortError"));
    this.#streams.clear();
    try { this.#worker.postMessage({ type: "dispose" }); } catch { /* ignore */ }
    try { this.#worker.terminate(); } catch { /* ignore */ }
  }
}
