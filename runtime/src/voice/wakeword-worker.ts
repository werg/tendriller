// Runs LiveKit WakeWord 2 streaming ONNX models (v2.2.0+, Apache-2.0) entirely inside this worker
// via SHA-256-verified ONNX Runtime Web (WASM single-threaded, zero SharedArrayBuffer required).
// Model contract: input `chunk` (float32 [1, 1280] = 80 ms @ 16 kHz) + recurrent state tensors,
// outputs `score` (float32 scalar) + `<state>_out` tensors; 25-frame silence warmup.

import { progressText, verifiedAsset } from "./verified-asset";

const FRAME_SAMPLES = 1280; // 80 ms at 16 kHz
const WARMUP_FRAMES = 25;   // 2.0 s of silence warmup

interface OrtTensor {
  readonly data: Float32Array | BigInt64Array | Int32Array | unknown;
  readonly dims: readonly number[];
  readonly type: string;
}

interface OrtInputMeta {
  readonly name: string;
  readonly isTensor?: boolean;
  readonly type?: string;
  readonly shape?: readonly (number | string)[];
}

interface OrtSession {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  readonly inputMetadata: readonly OrtInputMeta[];
  run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>>;
  release(): Promise<void>;
}

interface OrtGlobal {
  env: {
    wasm: {
      numThreads?: number;
      simd?: boolean;
      proxy?: boolean;
      wasmBinary?: ArrayBuffer;
      wasmPaths?: string | { mjs?: string; wasm?: string };
    };
  };
  Tensor: new (type: string, data: Float32Array | BigInt64Array, dims: readonly number[]) => OrtTensor;
  InferenceSession: {
    create(source: Uint8Array, options?: Record<string, unknown>): Promise<OrtSession>;
  };
}

interface WakeWordWorkerScope {
  ort?: OrtGlobal;
  postMessage(message: unknown): void;
  importScripts(...urls: string[]): void;
  onmessage: ((event: MessageEvent) => unknown) | null;
}

const scope = self as unknown as WakeWordWorkerScope;

interface LoadedStream {
  id: string;
  label: string;
  phrase: string;
  sha256: string;
  threshold: number;
  debounceMs: number;
  session: OrtSession;
  stateNames: string[];
  state: Record<string, OrtTensor>;
  warm: Record<string, OrtTensor>;
  pending: Float32Array;
  filled: number;
  lastDetectionAt: number;
}

let ortReady = false;
let glueBlobUrl: string | null = null;
let loaded: LoadedStream | null = null;
let busy = false;

const verified = (url: string, sha256: string, size: number | undefined, maximum: number, id: number, label: string) =>
  // A custom model may declare no size (0 or absent).
  verifiedAsset({ url, sha256, size: size || null, maximum, subject: "Wake-word", label },
    progress => scope.postMessage({ id, progress: progressText(label, progress) }));

async function ensureOrt(ortMeta: {
  script: string; script_sha256: string; script_size: number;
  glue: string; glue_sha256: string; glue_size: number;
  wasm: string; wasm_sha256: string; wasm_size: number;
}, id: number): Promise<OrtGlobal> {
  if (ortReady && scope.ort) return scope.ort;
  const [script, glue, wasm] = await Promise.all([
    verified(ortMeta.script, ortMeta.script_sha256, ortMeta.script_size, 524_288, id, "wake-word runtime"),
    verified(ortMeta.glue, ortMeta.glue_sha256, ortMeta.glue_size, 524_288, id, "wake-word wasm loader"),
    verified(ortMeta.wasm, ortMeta.wasm_sha256, ortMeta.wasm_size, 33_554_432, id, "ONNX WASM engine"),
  ]);
  const scriptUrl = URL.createObjectURL(new Blob([script], { type: "text/javascript" }));
  try { scope.importScripts(scriptUrl); }
  finally { URL.revokeObjectURL(scriptUrl); script.fill(0); }
  const ort = scope.ort;
  if (!ort?.InferenceSession || !ort?.Tensor) {
    wasm.fill(0);
    glue.fill(0);
    throw new Error("ONNX Runtime Web failed to initialize in worker");
  }
  if (glueBlobUrl) URL.revokeObjectURL(glueBlobUrl);
  glueBlobUrl = URL.createObjectURL(new Blob([glue], { type: "text/javascript" }));
  glue.fill(0);
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.wasm.wasmBinary = wasm.buffer;
  ort.env.wasm.wasmPaths = { mjs: glueBlobUrl };
  ortReady = true;
  return ort;
}

async function stepStream(stream: LoadedStream, chunk: Float32Array): Promise<number> {
  const ort = scope.ort!;
  const feeds: Record<string, OrtTensor> = {
    chunk: new ort.Tensor("float32", chunk, [1, FRAME_SAMPLES]),
    ...stream.state,
  };
  const out = await stream.session.run(feeds);
  const next: Record<string, OrtTensor> = {};
  for (const name of stream.stateNames) {
    const tensor = out[name];
    if (tensor) next[name.replace(/_out$/, "")] = tensor;
  }
  stream.state = next;
  const scoreData = out.score?.data as Float32Array | undefined;
  return scoreData && scoreData.length > 0 ? Number(scoreData[0]) : 0;
}

async function loadWakeModel(
  ort: OrtGlobal,
  modelMeta: { id: string; label: string; phrase: string; url: string; sha256: string; size?: number; threshold?: number; debounceSec?: number },
  id: number,
): Promise<LoadedStream> {
  if (loaded && loaded.sha256 === modelMeta.sha256) {
    loaded.threshold = modelMeta.threshold ?? loaded.threshold;
    loaded.debounceMs = Math.round((modelMeta.debounceSec ?? 2.0) * 1000);
    loaded.state = loaded.warm;
    loaded.filled = 0;
    loaded.lastDetectionAt = -Infinity;
    return loaded;
  }
  const modelBytes = await verified(modelMeta.url, modelMeta.sha256, modelMeta.size, 67_108_864, id, `wake word “${modelMeta.label}”`);
  scope.postMessage({ id, progress: `Preparing wake word “${modelMeta.label}”…` });
  let session: OrtSession;
  try {
    session = await ort.InferenceSession.create(modelBytes, { executionProviders: ["wasm"] });
  } finally {
    modelBytes.fill(0);
  }
  if (!session.inputNames.includes("chunk")) {
    await session.release().catch(() => {});
    throw new Error(`“${modelMeta.label}” is not a LiveKit WakeWord 2 streaming model (missing "chunk" input). Retrain with livekit-wakeword v2.`);
  }
  const initialState: Record<string, OrtTensor> = {};
  for (const input of session.inputMetadata ?? []) {
    if (input.name === "chunk") continue;
    const shape = input.isTensor && Array.isArray(input.shape) ? input.shape : [];
    if (!shape.length || !shape.every(d => typeof d === "number" && d > 0)) {
      await session.release().catch(() => {});
      throw new Error(`Wake-word state input "${input.name}" requires a fixed tensor shape`);
    }
    const dims = shape as number[];
    const size = dims.reduce((a, b) => a * b, 1);
    initialState[input.name] = input.type === "int64"
      ? new ort.Tensor("int64", new BigInt64Array(size), dims)
      : new ort.Tensor("float32", new Float32Array(size), dims);
  }
  const stateNames = session.outputNames.filter(n => n !== "score");
  const stream: LoadedStream = {
    id: modelMeta.id,
    label: modelMeta.label,
    phrase: modelMeta.phrase,
    sha256: modelMeta.sha256,
    threshold: typeof modelMeta.threshold === "number" && modelMeta.threshold > 0 && modelMeta.threshold <= 1 ? modelMeta.threshold : 0.5,
    debounceMs: Math.round((typeof modelMeta.debounceSec === "number" && modelMeta.debounceSec >= 0 ? modelMeta.debounceSec : 2.0) * 1000),
    session,
    stateNames,
    state: initialState,
    warm: initialState,
    pending: new Float32Array(FRAME_SAMPLES),
    filled: 0,
    lastDetectionAt: -Infinity,
  };
  const silence = new Float32Array(FRAME_SAMPLES);
  for (let i = 0; i < WARMUP_FRAMES; i++) await stepStream(stream, silence);
  stream.warm = stream.state;
  if (loaded) await loaded.session.release().catch(() => {});
  loaded = stream;
  return stream;
}

scope.onmessage = async (event: MessageEvent) => {
  const { id, action } = event.data ?? {};
  if (!Number.isSafeInteger(id)) return;
  if (busy) { scope.postMessage({ id, error: "Wake-word worker is busy" }); return; }
  busy = true;
  try {
    if (action === "init") {
      const { ort: ortMeta, model: modelMeta } = event.data;
      if (!ortMeta || !modelMeta) throw new Error("Wake-word initialization metadata is missing");
      const ort = await ensureOrt(ortMeta, id);
      const stream = await loadWakeModel(ort, modelMeta, id);
      scope.postMessage({ id, ready: true, modelId: stream.id, label: stream.label, phrase: stream.phrase });
      return;
    }

    if (action === "reset") {
      if (loaded) {
        loaded.state = loaded.warm;
        loaded.filled = 0;
        if (event.data.clearDebounce === true) loaded.lastDetectionAt = -Infinity;
      }
      scope.postMessage({ id, reset: true });
      return;
    }

    if (action === "frame") {
      if (!loaded) throw new Error("Wake-word model is not loaded");
      const buf = event.data.samples;
      if (!(buf instanceof ArrayBuffer) || !buf.byteLength || buf.byteLength % 4 || buf.byteLength > 16_000 * 4 * 4) {
        throw new Error("Wake-word audio frame is invalid");
      }
      const samples = new Float32Array(buf);
      let best = 0;
      let pos = 0;
      try {
        while (pos < samples.length) {
          const n = Math.min(FRAME_SAMPLES - loaded.filled, samples.length - pos);
          for (let i = 0; i < n; i++) {
            const v = samples[pos + i]!;
            loaded.pending[loaded.filled + i] = Number.isFinite(v) ? (v > 1 ? 1 : v < -1 ? -1 : v) : 0;
          }
          loaded.filled += n;
          pos += n;
          if (loaded.filled === FRAME_SAMPLES) {
            const chunk = loaded.pending;
            loaded.pending = new Float32Array(FRAME_SAMPLES);
            loaded.filled = 0;
            best = Math.max(best, await stepStream(loaded, chunk));
          }
        }
      } finally {
        samples.fill(0);
      }
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      const detected = best >= loaded.threshold && (now - loaded.lastDetectionAt >= loaded.debounceMs);
      if (detected) {
        loaded.lastDetectionAt = now;
        loaded.state = loaded.warm;
        loaded.filled = 0;
      }
      scope.postMessage({
        id,
        score: best,
        detected,
        ...(detected ? { modelId: loaded.id, label: loaded.label, phrase: loaded.phrase, confidence: best } : {}),
      });
      return;
    }

    throw new Error("Unknown wake-word action");
  } catch (err) {
    scope.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
  } finally {
    busy = false;
  }
};
