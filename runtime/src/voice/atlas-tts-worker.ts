/// Dedicated Web Worker for Atlas TTS (devpatel19/atlas-tts, Apache-2.0).
/// Verifies SHA-256 digests of the WASM engine and model data, caches verified
/// bytes in Cache Storage, and streams 24 kHz Float32 PCM chunks with mid-utterance
/// cancellation support.

import { verifiedAsset } from "./verified-asset";

const ATLAS_SIZE_TXT = "c 128\ntext 3\ntext_ff 256\nsteps 4\nff 384\nkernel 7\npredictor 96\n";
const OUT_CHUNK_SAMPLES = 8192;

interface AtlasWasmExports {
  memory: WebAssembly.Memory;
  __wasm_call_ctors?: () => void;
  blood_alloc(size: number, align: number): number;
  blood_free(ptr: number, size: number): void;
  atlas_init(wPtr: number, wLen: number, sPtr: number, sLen: number, fPtr: number, fLen: number): bigint;
  atlas_begin(handle: bigint, textPtr: number, textLen: number): number;
  atlas_next(handle: bigint, outPtr: number, outCap: number): number;
  atlas_free(handle: bigint): number;
}

interface InitConfig {
  wasmUrl: string;
  wasmSha256: string;
  wasmSize: number;
  weightsUrl: string;
  weightsFallbackUrl?: string | null;
  weightsSha256: string;
  weightsSize: number;
  frontUrl: string;
  frontFallbackUrl?: string | null;
  frontSha256: string;
  frontSize: number;
}

type WorkerCommand =
  | { type: "init"; id: number; config: InitConfig }
  | { type: "synthesize"; id: number; text: string }
  | { type: "cancel"; id: number }
  | { type: "dispose" };

let exportsRef: AtlasWasmExports | null = null;
let engineHandle = 0n;
let outPtr = 0;
let disposed = false;
const cancelled = new Set<number>();

const encoder = new TextEncoder();

function post(message: Record<string, unknown>, transfer?: Transferable[]) {
  (self as unknown as { postMessage(msg: unknown, transfer?: Transferable[]): void }).postMessage(
    message,
    transfer ?? [],
  );
}

function allocAndCopy(wasm: AtlasWasmExports, bytes: Uint8Array): number {
  const ptr = wasm.blood_alloc(bytes.byteLength, 16) >>> 0;
  if (!ptr) throw new Error(`Atlas TTS allocation failed (${bytes.byteLength} bytes)`);
  new Uint8Array(wasm.memory.buffer, ptr, bytes.byteLength).set(bytes);
  return ptr;
}

function releaseEngine() {
  if (exportsRef) {
    try {
      if (outPtr) {
        exportsRef.blood_free(outPtr, OUT_CHUNK_SAMPLES * 4);
        outPtr = 0;
      }
      if (engineHandle !== 0n) {
        exportsRef.atlas_free(engineHandle);
        engineHandle = 0n;
      }
    } catch { /* ignore teardown traps */ }
    exportsRef = null;
  }
}

async function handleInit(id: number, config: InitConfig) {
  if (disposed) return;
  if (exportsRef && engineHandle !== 0n) {
    post({ type: "ready", id, sampleRate: 24000 });
    return;
  }
  const total = config.wasmSize + config.weightsSize + config.frontSize;
  const received = new Map<string, number>();
  let allCached = true;
  let lastProgressAt = 0;
  const reportProgress = () => {
    const loaded = Math.min(total, [...received.values()].reduce((sum, bytes) => sum + bytes, 0));
    const now = performance.now();
    if (now - lastProgressAt < 80 && loaded < total) return;
    lastProgressAt = now;
    post({ type: "progress", id, loaded, total, cached: allCached });
  };
  const fetchAsset = (label: string, url: string, sha256: string, size: number, fallbackUrl?: string | null) =>
    verifiedAsset({ url, fallbackUrl, sha256, size, maximum: size, subject: "Fast voice", label }, progress => {
      if (progress.stage !== "cached") allCached = false;
      received.set(label, progress.received);
      reportProgress();
    });

  try {
    const [wasmBytes, weightsBytes, frontBytes] = await Promise.all([
      fetchAsset("engine", config.wasmUrl, config.wasmSha256, config.wasmSize),
      fetchAsset("weights", config.weightsUrl, config.weightsSha256, config.weightsSize, config.weightsFallbackUrl),
      fetchAsset("dictionary", config.frontUrl, config.frontSha256, config.frontSize, config.frontFallbackUrl),
    ]);
    if (disposed) return;

    const instantiated = await WebAssembly.instantiate(wasmBytes, {});
    const wasm = instantiated.instance.exports as unknown as AtlasWasmExports;
    if (typeof wasm.__wasm_call_ctors === "function") wasm.__wasm_call_ctors();

    const sizeBytes = encoder.encode(ATLAS_SIZE_TXT);
    const pWeights = allocAndCopy(wasm, weightsBytes);
    const pSize = allocAndCopy(wasm, sizeBytes);
    const pFront = allocAndCopy(wasm, frontBytes);
    let handle = 0n;
    try {
      handle = wasm.atlas_init(pWeights, weightsBytes.byteLength, pSize, sizeBytes.byteLength, pFront, frontBytes.byteLength);
    } finally {
      wasm.blood_free(pWeights, weightsBytes.byteLength);
      wasm.blood_free(pSize, sizeBytes.byteLength);
      wasm.blood_free(pFront, frontBytes.byteLength);
    }
    if (handle === 0n) throw new Error("Atlas TTS engine failed to initialize");
    const scratch = wasm.blood_alloc(OUT_CHUNK_SAMPLES * 4, 16) >>> 0;
    if (!scratch) {
      wasm.atlas_free(handle);
      throw new Error("Atlas TTS output buffer allocation failed");
    }
    exportsRef = wasm;
    engineHandle = handle;
    outPtr = scratch;
    post({ type: "ready", id, sampleRate: 24000 });
  } catch (err) {
    releaseEngine();
    post({ type: "error", id, message: err instanceof Error ? err.message : String(err) });
  }
}

const yieldTick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

let synthQueue = Promise.resolve();

function scheduleSynthesize(id: number, text: string) {
  synthQueue = synthQueue.then(() => runSynthesize(id, text)).catch(() => {});
}

async function runSynthesize(id: number, text: string) {
  if (disposed || cancelled.has(id)) {
    cancelled.delete(id);
    post({ type: "cancelled", id });
    return;
  }
  const wasm = exportsRef;
  if (!wasm || engineHandle === 0n || !outPtr) {
    post({ type: "error", id, message: "Atlas TTS engine is not initialized" });
    return;
  }
  const trimmed = String(text || "").trim();
  if (!trimmed) {
    post({ type: "done", id });
    return;
  }
  try {
    const utf8 = encoder.encode(trimmed);
    const pText = allocAndCopy(wasm, utf8);
    let sentences = 0;
    try {
      sentences = wasm.atlas_begin(engineHandle, pText, utf8.byteLength) >>> 0;
    } finally {
      wasm.blood_free(pText, utf8.byteLength);
    }
    if (sentences === 0) {
      post({ type: "done", id });
      return;
    }
    for (;;) {
      if (disposed || cancelled.has(id)) {
        cancelled.delete(id);
        post({ type: "cancelled", id });
        return;
      }
      const n = wasm.atlas_next(engineHandle, outPtr, OUT_CHUNK_SAMPLES) >>> 0;
      if (n === 0) break;
      const view = new Float32Array(wasm.memory.buffer, outPtr, n);
      const pcm = new Float32Array(n);
      pcm.set(view);
      post({ type: "chunk", id, pcm }, [pcm.buffer]);
      // Yield between chunks so cancel/barge-in commands are processed immediately.
      await yieldTick();
    }
    post({ type: "done", id });
  } catch (err) {
    post({ type: "error", id, message: err instanceof Error ? err.message : String(err) });
  } finally {
    cancelled.delete(id);
  }
}

self.addEventListener("message", (event: MessageEvent<WorkerCommand>) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "init") {
    void handleInit(msg.id, msg.config);
  } else if (msg.type === "synthesize") {
    scheduleSynthesize(msg.id, msg.text);
  } else if (msg.type === "cancel") {
    cancelled.add(msg.id);
  } else if (msg.type === "dispose") {
    disposed = true;
    releaseEngine();
    self.close();
  }
});
