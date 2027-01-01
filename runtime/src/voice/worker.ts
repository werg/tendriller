// Runs verified on-device ASR engines entirely in this page's worker:
//  - Telegram TinyASR v10 (default): pure Rust WASM + Silero VAD + neural end-of-turn + 75 languages
//  - Cactus Whistle v4 (selectable lightweight 18.2 MB option): 7 EU languages
// Both backends verify SHA-256 digests before execution/loading and cache verified bytes in Cache Storage.
import { RUNTIME_FEATURES } from "../../resources.ts";
import { matchWakePhrase } from "./wakeword";

/** The members of the Emscripten Cactus Whistle engine this worker calls. */
interface CactusEngine {
  HEAPU8: Uint8Array;
  _malloc(bytes: number): number;
  _free(pointer: number): void;
  _cactus_load(pointer: number, bytes: bigint): number;
  _cactus_stream_transcribe_process?: unknown;
  _cactus_stream_transcribe_stop?: unknown;
  ccall(name: string, returns: "number", types: string[], args: unknown[]): number;
  UTF8ToString(pointer: number): string;
}
declare const createCactus: (options: Record<string, unknown>) => Promise<CactusEngine>;

/** The exports of Telegram TinyASR's pure Rust WebAssembly build (tinyasr.wasm / tinyasr-relaxed.wasm). */
interface TinyAsrWasmExports {
  memory: WebAssembly.Memory;
  tinyasr_version(): number;
  tinyasr_alloc(bytes: number): number;
  tinyasr_dealloc(ptr: number, bytes: number): void;
  tinyasr_clock(): number;
  tinyasr_load(asrPtr: number, asrLen: number, vadPtr: number, vadLen: number, errPtr: number, errLen: number): number;
  tinyasr_free(modelPtr: number): void;
  tinyasr_lang_count(modelPtr: number): number;
  tinyasr_lang(modelPtr: number, index: number): number;
  tinyasr_session_new(modelPtr: number, langPtr: number, clockFn: number, beam: number, lowCpu: number, errPtr: number, errLen: number): number;
  tinyasr_session_set_context?(sessionPtr: number, titlePtr: number, descPtr: number, capPtr: number, score: number): void;
  tinyasr_session_push(sessionPtr: number, pcmPtr: number, samples: number): number;
  tinyasr_session_finish(sessionPtr: number): number;
  tinyasr_session_free(sessionPtr: number): void;
  tinyasr_file_new(modelPtr: number, langPtr: number, beam: number, errPtr: number, errLen: number): number;
  tinyasr_file_set_context?(filePtr: number, titlePtr: number, descPtr: number, capPtr: number, score: number): void;
  tinyasr_file_push(filePtr: number, pcmPtr: number, samples: number): void;
  tinyasr_file_finish(filePtr: number): void;
  tinyasr_file_next(filePtr: number): number;
  tinyasr_file_free(filePtr: number): void;
}

interface TinyAsrWord {
  text: string;
  join?: boolean;
  start?: number;
  end?: number;
}

interface TinyAsrEvent {
  type: "commit" | "replace" | "partial" | "eou";
  words?: TinyAsrWord[];
  open?: TinyAsrWord[];
  tail?: TinyAsrWord[];
  p?: number;
  at?: number;
}

interface ContextBiasPayload {
  title?: string;
  description?: string;
  caption?: string;
  terms?: string[];
  score?: number;
}

const MODEL_CACHE_NAME = "tendril-models-v1";
const WHISTLE_LANGUAGES = new Set<string>(RUNTIME_FEATURES.speech.languages);
const TINYASR_BEAM = 1; // Greedy full-context second pass: fast single-threaded WASM with punctuation/capitalization.

let backend: "whistle" | "tinyasr" | null = null;
let engine: CactusEngine | null = null;
let tinyasr: TinyAsrWasmExports | null = null;
let tinyasrVad: Uint8Array<ArrayBuffer> | null = null;
const tinyasrModels = new Map<string, { ptr: number; langs: string[] }>();
const tinyasrLangToPack = new Map<string, string>();
let tinyasrDefaultPackId: string | null = null;
let busy = false;

interface SpeechWorkerScope {
  location?: { href: string };
  caches?: CacheStorage;
  postMessage(message: unknown): void;
  importScripts(...urls: string[]): void;
  onmessage: ((event: MessageEvent) => unknown) | null;
}
const scope = self as Window & typeof globalThis as SpeechWorkerScope;

interface ActiveStream {
  backend: "whistle" | "tinyasr";
  sessionId: string;
  language: string;
  confirmed: string;
  pending: string;
  native: boolean;
  fallbackChunks: Float32Array[];
  totalSamples: number;
  tinySessionPtr: number;
  committedWords: TinyAsrWord[];
  openWords: TinyAsrWord[];
  tailWords: TinyAsrWord[];
  lastEou?: number;
}
let activeStream: ActiveStream | null = null;

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

function modelCacheKey(expectedSha256: string): string {
  try {
    return new URL(`/_tendril/model-cache/${expectedSha256}`, scope.location?.href || "https://tendril.local/").href;
  } catch {
    return `https://tendril.local/_tendril/model-cache/${expectedSha256}`;
  }
}

async function openModelCache(): Promise<Cache | null> {
  try {
    if (typeof scope.caches?.open !== "function") return null;
    return await scope.caches.open(MODEL_CACHE_NAME);
  } catch {
    return null;
  }
}

async function readCachedAsset(expected: string, declared: number | null, id: number, label: string): Promise<Uint8Array<ArrayBuffer> | null> {
  const cache = await openModelCache();
  if (!cache) return null;
  const key = modelCacheKey(expected);
  try {
    const hit = await cache.match(key);
    if (!hit) return null;
    scope.postMessage({ id, progress: `Loading cached ${label}…` });
    const buf = await hit.arrayBuffer();
    if (declared !== null && buf.byteLength !== declared) {
      await cache.delete(key).catch(() => {});
      return null;
    }
    const bytes = new Uint8Array(buf);
    if (await sha256Hex(bytes) !== expected) {
      await cache.delete(key).catch(() => {});
      return null;
    }
    return bytes;
  } catch {
    await cache.delete(key).catch(() => {});
    return null;
  }
}

async function writeCachedAsset(expected: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
  const cache = await openModelCache();
  if (!cache) return;
  try {
    const response = new Response(bytes.slice().buffer, {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Tendril-Sha256": expected,
      },
    });
    await cache.put(modelCacheKey(expected), response);
  } catch {
    // Non-fatal in private browsing or tight storage quota.
  }
}

async function verified(
  url: string,
  expected: string,
  size: unknown,
  maximum: number,
  id: number,
  label: string,
  options: { fallbackUrl?: string | null } = {},
): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected)) throw new Error("Speech asset requires a pinned SHA-256 digest");
  if (typeof url !== "string" || !/^https?:/.test(new URL(url, scope.location?.href).href)) throw new Error("Invalid speech asset URL");
  const declared = size === undefined ? null : size;
  if (declared !== null && (typeof declared !== "number" || !Number.isSafeInteger(declared) || declared <= 0 || declared > maximum)) throw new Error("Invalid speech asset size");

  const cached = await readCachedAsset(expected, declared, id, label);
  if (cached) return cached;

  const downloadFrom = async (targetUrl: string, allowRedirects: boolean): Promise<Response> => {
    return fetch(targetUrl, {
      credentials: allowRedirects ? "omit" : "same-origin",
      redirect: allowRedirects ? "follow" : "error",
    });
  };

  let response: Response;
  try {
    response = await downloadFrom(url, false);
    if (!response.ok && options.fallbackUrl && /^https:\/\//.test(options.fallbackUrl)) {
      response = await downloadFrom(options.fallbackUrl, true);
    }
  } catch (err) {
    if (options.fallbackUrl && /^https:\/\//.test(options.fallbackUrl)) {
      response = await downloadFrom(options.fallbackUrl, true);
    } else {
      throw err;
    }
  }

  if (!response.ok) {
    let detail = "";
    try {
      const body = await response.clone().json() as { error?: { message?: string } };
      if (typeof body?.error?.message === "string" && body.error.message.trim()) detail = `: ${body.error.message.trim()}`;
    } catch { /* non-JSON error body */ }
    throw new Error(`Speech ${label} download failed (${response.status}${detail})`);
  }
  const total = Number(response.headers.get("Content-Length")) || declared || 0;
  if (total > maximum) throw new Error("Speech asset exceeds its download limit");
  if (!response.body) throw new Error("Speech download unavailable");
  const reader = response.body.getReader();
  const limit = declared ?? maximum;
  // Single pre-allocated buffer when size is pinned avoids double-buffering large weights in RAM.
  let bytes: Uint8Array<ArrayBuffer> | null = declared !== null ? new Uint8Array(declared) : null;
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (received + value.length > limit) throw new Error("Speech asset exceeds its declared size");
      if (bytes) {
        bytes.set(value, received);
      } else {
        chunks.push(value);
      }
      received += value.length;
      scope.postMessage({ id, progress: `Downloading ${label}… ${total ? `${Math.min(100, Math.round(received / total * 100))}%` : `${(received / 1048576).toFixed(1)} MB`}` });
    }
  } catch (error) { await reader.cancel().catch(() => {}); throw error; }
  finally { reader.releaseLock(); }
  if (declared !== null && received !== declared) throw new Error("Speech asset size mismatch");
  if (!bytes) {
    bytes = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  }
  scope.postMessage({ id, progress: `Verifying ${label}…` });
  if (await sha256Hex(bytes) !== expected) throw new Error("Speech asset hash mismatch");
  await writeCachedAsset(expected, bytes);
  return bytes;
}

async function maybeGunzip(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  if (bytes.byteLength < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  if (typeof DecompressionStream !== "function") {
    throw new Error("This browser does not support DecompressionStream for compressed TinyASR models. Switch to Whistle or update your browser.");
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  const out = await new Response(stream).arrayBuffer();
  return new Uint8Array(out);
}

function validateSamples(buffer: unknown, maxSeconds: number): Float32Array {
  const maximum = 16_000 * maxSeconds;
  if (!(buffer instanceof ArrayBuffer) || !buffer.byteLength || buffer.byteLength % 4 || buffer.byteLength > maximum * 4) {
    throw new Error("Speech audio exceeds its bounded window");
  }
  const samples = new Float32Array(buffer);
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i]!;
    if (!Number.isFinite(sample) || Math.abs(sample) > 1) throw new Error("Invalid microphone samples");
  }
  return samples;
}

// ── TinyASR WASM helpers ────────────────────────────────────────────────────

let utf8Encoder: TextEncoder | null = null;
let utf8Decoder: TextDecoder | null = null;

function tinyMem(): Uint8Array {
  return new Uint8Array(tinyasr!.memory.buffer);
}

function tinyReadCStr(ptr: number): string {
  if (!ptr) return "";
  const m = tinyMem();
  let end = ptr;
  while (end < m.length && m[end] !== 0) end++;
  utf8Decoder ??= new TextDecoder();
  return utf8Decoder.decode(m.subarray(ptr, end));
}

function tinyPutBytes(bytes: Uint8Array): [number, number] {
  const x = tinyasr!;
  const ptr = x.tinyasr_alloc(bytes.length);
  if (!ptr) throw new Error("Could not allocate TinyASR memory");
  tinyMem().set(bytes, ptr);
  return [ptr, bytes.length];
}

function tinyPutCStr(text: string): [number, number] {
  utf8Encoder ??= new TextEncoder();
  return tinyPutBytes(utf8Encoder.encode(`${text}\0`));
}

function tinyFree([ptr, len]: [number, number]): void {
  if (ptr) tinyasr!.tinyasr_dealloc(ptr, len);
}

function formatTinyWords(words: readonly TinyAsrWord[]): string {
  let out = "";
  for (const w of words) {
    const token = String(w?.text ?? "");
    if (!token) continue;
    if (!out || w.join === true || token === "\n" || token === "\n\n" || out.endsWith("\n")) {
      out += token;
    } else {
      out += ` ${token}`;
    }
  }
  return out.trim().slice(0, 8192);
}

function resolveTinyPackForLanguage(language: string): { ptr: number; code: string } {
  const requested = String(language || "").trim();
  const lower = requested.toLowerCase();
  const primary = lower.split(/[-_]/)[0] ?? "";
  const directPackId = tinyasrLangToPack.get(lower) ?? tinyasrLangToPack.get(primary) ?? tinyasrDefaultPackId;
  if (!directPackId) throw new Error("TinyASR model is not loaded");
  const entry = tinyasrModels.get(directPackId);
  if (!entry) throw new Error(`TinyASR language pack "${directPackId}" is not loaded`);
  const exact = entry.langs.find(c => c.toLowerCase() === lower)
    ?? entry.langs.find(c => c.toLowerCase() === primary)
    ?? entry.langs.find(c => c.toLowerCase().split(/[-_]/)[0] === primary);
  if (!exact) {
    throw new Error(`Unsupported speech language "${requested}" in loaded TinyASR pack (${entry.langs.join(", ")})`);
  }
  return { ptr: entry.ptr, code: exact };
}

function applyTinyContext(
  kind: "session" | "file",
  handlePtr: number,
  context?: ContextBiasPayload | null,
): void {
  if (!context || !tinyasr) return;
  const setter = kind === "session" ? tinyasr.tinyasr_session_set_context : tinyasr.tinyasr_file_set_context;
  if (typeof setter !== "function") return;
  const titleText = typeof context.title === "string" ? context.title.trim().slice(0, 512) : "";
  const descParts = [
    typeof context.description === "string" ? context.description.trim() : "",
    Array.isArray(context.terms) ? context.terms.filter(t => typeof t === "string" && t.trim()).join(", ") : "",
  ].filter(Boolean);
  const descText = descParts.join(" ").slice(0, 1024);
  const capText = typeof context.caption === "string" ? context.caption.trim().slice(0, 512) : "";
  if (!titleText && !descText && !capText) return;
  const t = titleText ? tinyPutCStr(titleText) : ([0, 0] as [number, number]);
  const d = descText ? tinyPutCStr(descText) : ([0, 0] as [number, number]);
  const c = capText ? tinyPutCStr(capText) : ([0, 0] as [number, number]);
  try {
    const score = typeof context.score === "number" && Number.isFinite(context.score) && context.score > 0 ? context.score : 0;
    setter(handlePtr, t[0], d[0], c[0], score);
  } finally {
    tinyFree(t);
    tinyFree(d);
    tinyFree(c);
  }
}

function loadTinyAsrPackBytes(packId: string, asrBytes: Uint8Array<ArrayBuffer>): string[] {
  const x = tinyasr!;
  if (!tinyasrVad) throw new Error("Silero VAD is not loaded");
  const existing = tinyasrModels.get(packId);
  if (existing) return existing.langs;

  const asr = tinyPutBytes(asrBytes);
  const vad = tinyPutBytes(tinyasrVad);
  const errPtr = x.tinyasr_alloc(256);
  let ptr = 0;
  let errText = "";
  try {
    tinyMem()[errPtr] = 0;
    ptr = x.tinyasr_load(asr[0], asr[1], vad[0], vad[1], errPtr, 256);
    errText = tinyReadCStr(errPtr);
  } finally {
    tinyFree(asr);
    tinyFree(vad);
    x.tinyasr_dealloc(errPtr, 256);
    asrBytes.fill(0);
  }
  if (!ptr) throw new Error(errText || `Could not load TinyASR language pack "${packId}"`);
  const count = x.tinyasr_lang_count(ptr);
  const langs: string[] = [];
  for (let i = 0; i < count; i++) {
    const code = tinyReadCStr(x.tinyasr_lang(ptr, i));
    if (code) {
      langs.push(code);
      tinyasrLangToPack.set(code.toLowerCase(), packId);
      const primary = code.toLowerCase().split(/[-_]/)[0];
      if (primary && !tinyasrLangToPack.has(primary)) tinyasrLangToPack.set(primary, packId);
    }
  }
  tinyasrModels.set(packId, { ptr, langs });
  if (!tinyasrDefaultPackId) tinyasrDefaultPackId = packId;
  return langs;
}

function runTinyBatchTranscribe(samples: Float32Array, language: string, context?: ContextBiasPayload | null): string {
  const x = tinyasr!;
  const { ptr: modelPtr, code } = resolveTinyPackForLanguage(language);
  const langBuf = tinyPutCStr(code);
  const errPtr = x.tinyasr_alloc(512);
  let filePtr = 0;
  let errText = "";
  try {
    tinyMem()[errPtr] = 0;
    filePtr = x.tinyasr_file_new(modelPtr, langBuf[0], TINYASR_BEAM, errPtr, 512);
    errText = tinyReadCStr(errPtr);
  } finally {
    tinyFree(langBuf);
    x.tinyasr_dealloc(errPtr, 512);
  }
  if (!filePtr) {
    samples.fill(0);
    throw new Error(errText || "Could not start TinyASR transcription");
  }
  const words: TinyAsrWord[] = [];
  const drain = () => {
    for (;;) {
      const jsonPtr = x.tinyasr_file_next(filePtr);
      if (!jsonPtr) break;
      const chunk = JSON.parse(tinyReadCStr(jsonPtr)) as TinyAsrWord[];
      if (Array.isArray(chunk)) words.push(...chunk);
    }
  };
  try {
    applyTinyContext("file", filePtr, context);
    const chunkSize = 80_000; // 5 s slices
    for (let offset = 0; offset < samples.length; offset += chunkSize) {
      const slice = samples.subarray(offset, Math.min(samples.length, offset + chunkSize));
      const pcmPtr = x.tinyasr_alloc(slice.length * 4);
      if (!pcmPtr) throw new Error("Could not allocate audio buffer");
      try {
        new Float32Array(x.memory.buffer, pcmPtr, slice.length).set(slice);
        x.tinyasr_file_push(filePtr, pcmPtr, slice.length);
      } finally {
        new Uint8Array(x.memory.buffer, pcmPtr, slice.length * 4).fill(0);
        x.tinyasr_dealloc(pcmPtr, slice.length * 4);
      }
      drain();
    }
    x.tinyasr_file_finish(filePtr);
    drain();
    return formatTinyWords(words);
  } finally {
    x.tinyasr_file_free(filePtr);
    samples.fill(0);
  }
}

function consumeTinyStreamEvents(stream: ActiveStream, rawJson: string): void {
  if (!rawJson) return;
  let events: TinyAsrEvent[];
  try { events = JSON.parse(rawJson) as TinyAsrEvent[]; } catch { return; }
  if (!Array.isArray(events)) return;
  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    if (ev.type === "commit" && Array.isArray(ev.words)) {
      stream.committedWords.push(...ev.words);
      stream.openWords = [];
      stream.tailWords = [];
    } else if (ev.type === "replace" && Array.isArray(ev.words)) {
      stream.committedWords = [...ev.words];
      stream.openWords = [];
      stream.tailWords = [];
    } else if (ev.type === "partial") {
      stream.openWords = Array.isArray(ev.open) ? ev.open : [];
      stream.tailWords = Array.isArray(ev.tail) ? ev.tail : [];
    } else if (ev.type === "eou" && typeof ev.p === "number") {
      stream.lastEou = ev.p;
    }
  }
  stream.confirmed = formatTinyWords(stream.committedWords);
  stream.pending = formatTinyWords([...stream.openWords, ...stream.tailWords]);
}

// ── Cactus Whistle helpers ──────────────────────────────────────────────────

function runBatchTranscribe(samples: Float32Array, language: string): string {
  const cactus = engine!; // loaded: requests are refused before that
  let pcmPtr = 0, outPtr = 0;
  try {
    pcmPtr = cactus._malloc(samples.byteLength);
    outPtr = cactus._malloc(65536);
    if (!pcmPtr || !outPtr) throw new Error("Could not allocate transcription memory");
    cactus.HEAPU8.set(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength), pcmPtr);
    const code = cactus.ccall(
      "cactus_transcribe",
      "number",
      ["number", "number", "string", "string", "number", "number", "number"],
      [pcmPtr, samples.length, language, null, 0, outPtr, 65536],
    );
    if (code < 0) throw new Error("On-device speech recognition failed");
    return String(JSON.parse(cactus.UTF8ToString(outPtr)).text ?? "").trim().slice(0, 8192);
  } finally {
    if (pcmPtr) { cactus.HEAPU8.fill(0, pcmPtr, pcmPtr + samples.byteLength); cactus._free(pcmPtr); }
    if (outPtr) { cactus.HEAPU8.fill(0, outPtr, outPtr + 65536); cactus._free(outPtr); }
    samples.fill(0);
  }
}

function hasNativeStreaming(): boolean {
  if (backend === "tinyasr") return !!tinyasr;
  return !!engine
    && typeof engine._cactus_stream_transcribe_process === "function"
    && typeof engine._cactus_stream_transcribe_stop === "function";
}

function stopNativeStreamSafe(): string {
  if (backend === "tinyasr") {
    if (activeStream?.tinySessionPtr && tinyasr) {
      const ptr = activeStream.tinySessionPtr;
      activeStream.tinySessionPtr = 0;
      try {
        consumeTinyStreamEvents(activeStream, tinyReadCStr(tinyasr.tinyasr_session_finish(ptr)));
      } finally {
        tinyasr.tinyasr_session_free(ptr);
      }
      return joinTokens(activeStream.confirmed, activeStream.pending);
    }
    return "";
  }
  if (!hasNativeStreaming()) return "";
  const cactus = engine!; // loaded: requests are refused before that
  let outPtr = 0;
  try {
    outPtr = cactus._malloc(65536);
    if (!outPtr) return "";
    const code = cactus.ccall("cactus_stream_transcribe_stop", "number", ["number", "number"], [outPtr, 65536]);
    if (code < 0) return "";
    const parsed = JSON.parse(cactus.UTF8ToString(outPtr));
    return String(parsed?.text ?? "").trim();
  } catch {
    return "";
  } finally {
    if (outPtr) { cactus.HEAPU8.fill(0, outPtr, outPtr + 65536); cactus._free(outPtr); }
  }
}

function joinTokens(a: string, b: string): string {
  const left = a.trim();
  const right = b.trim();
  if (!left) return right;
  if (!right) return left;
  return `${left} ${right}`.slice(0, 8192);
}

scope.onmessage = async (event: MessageEvent) => {
  const { id, action } = event.data ?? {};
  if (!Number.isSafeInteger(id)) return;
  if (busy) { scope.postMessage({ id, error: "Speech worker is busy" }); return; }
  busy = true;
  try {
    // ── Init: Telegram TinyASR v10 ────────────────────────────────────────
    if (action === "init-tinyasr" || (action === "init" && event.data.backend === "tinyasr")) {
      const res = event.data.tinyasr;
      if (!res) throw new Error("TinyASR resource metadata is missing");
      if (!tinyasr) {
        // Prefer relaxed SIMD when supported by this browser's WebAssembly engine.
        let wasmBytes: Uint8Array<ArrayBuffer> | null = null;
        if (res.wasm_relaxed && res.wasm_relaxed_sha256) {
          try {
            const candidate = await verified(res.wasm_relaxed, res.wasm_relaxed_sha256, res.wasm_relaxed_size, 4_194_304, id, "TinyASR engine");
            if (typeof WebAssembly.validate === "function" && WebAssembly.validate(candidate)) {
              wasmBytes = candidate;
            }
          } catch { /* fall back to standard SIMD128 build */ }
        }
        if (!wasmBytes) {
          wasmBytes = await verified(res.wasm, res.wasm_sha256, res.wasm_size, 4_194_304, id, "TinyASR engine");
        }
        const vadGz = await verified(res.vad, res.vad_sha256, res.vad_size, 8_388_608, id, "Silero VAD");
        tinyasrVad = await maybeGunzip(vadGz);
        vadGz.fill(0);
        scope.postMessage({ id, progress: "Initializing TinyASR WebAssembly…" });
        const compiled = await WebAssembly.compile(wasmBytes);
        wasmBytes.fill(0);
        const instance = await WebAssembly.instantiate(compiled, {
          env: { now: () => (typeof performance !== "undefined" ? performance.now() : Date.now()) / 1000 },
        });
        tinyasr = instance.exports as unknown as TinyAsrWasmExports;
        backend = "tinyasr";
      }
      if (res.pack) {
        const pack = res.pack;
        if (!tinyasrModels.has(pack.id)) {
          const packGz = await verified(
            pack.url,
            pack.sha256,
            pack.size,
            67_108_864,
            id,
            `TinyASR ${pack.name || pack.id} pack`,
            { fallbackUrl: pack.fallbackUrl },
          );
          scope.postMessage({ id, progress: `Preparing ${pack.name || pack.id} language pack…` });
          const packBytes = await maybeGunzip(packGz);
          packGz.fill(0);
          loadTinyAsrPackBytes(pack.id, packBytes);
        }
      }
      scope.postMessage({ id, ready: true, streaming: true, engine: "tinyasr" });
      return;
    }

    if (action === "load-tinyasr-pack") {
      if (backend !== "tinyasr" || !tinyasr) throw new Error("TinyASR engine is not initialized");
      const pack = event.data.pack;
      if (!pack || typeof pack.id !== "string") throw new Error("TinyASR pack metadata is missing");
      if (!tinyasrModels.has(pack.id)) {
        const packGz = await verified(
          pack.url,
          pack.sha256,
          pack.size,
          67_108_864,
          id,
          `TinyASR ${pack.name || pack.id} pack`,
          { fallbackUrl: pack.fallbackUrl },
        );
        scope.postMessage({ id, progress: `Preparing ${pack.name || pack.id} language pack…` });
        const packBytes = await maybeGunzip(packGz);
        packGz.fill(0);
        loadTinyAsrPackBytes(pack.id, packBytes);
      }
      scope.postMessage({ id, ready: true, packId: pack.id, engine: "tinyasr" });
      return;
    }

    // ── Init: Cactus Whistle v4 ───────────────────────────────────────────
    if (action === "init") {
      if (engine) throw new Error("Speech model is already loaded");
      const { engine: assets, modelUrl, modelSha256, modelSize } = event.data;
      if (!assets) throw new Error("Speech engine metadata is missing");
      const [script, wasm, model] = await Promise.all([
        verified(assets.script, assets.script_sha256, assets.script_size, 262_144, id, "speech code"),
        verified(assets.wasm, assets.wasm_sha256, assets.wasm_size, 4_194_304, id, "speech engine"),
        verified(modelUrl, modelSha256, modelSize, 33_554_432, id, "speech model"),
      ]);
      // Execute exactly the verified script bytes, with no second network request.
      const scriptUrl = URL.createObjectURL(new Blob([script], { type: "text/javascript" }));
      try { scope.importScripts(scriptUrl); }
      finally { URL.revokeObjectURL(scriptUrl); script.fill(0); }
      scope.postMessage({ id, progress: "Preparing on-device speech…" });
      const loaded = await createCactus({ wasmBinary: wasm.buffer });
      const ptr = loaded._malloc(model.byteLength);
      if (!ptr) throw new Error("Could not allocate speech model memory");
      try {
        loaded.HEAPU8.set(model, ptr);
        const code = loaded._cactus_load(ptr, BigInt(model.byteLength));
        if (code < 0) throw new Error("Could not load the verified speech model");
        engine = loaded;
        backend = "whistle";
      } finally { loaded._free(ptr); model.fill(0); }
      scope.postMessage(hasNativeStreaming() ? { id, ready: true, streaming: true } : { id, ready: true });
      return;
    }

    // ── Streaming ASR (TinyASR or Whistle) ────────────────────────────────
    if (action === "stream-start") {
      if (!backend) throw new Error("Speech model is not loaded");
      const language = String(event.data.language || "");
      const sessionId = typeof event.data.sessionId === "string" && event.data.sessionId ? event.data.sessionId : String(id);
      if (activeStream?.native) stopNativeStreamSafe();

      if (backend === "tinyasr") {
        const x = tinyasr!;
        const { ptr: modelPtr, code } = resolveTinyPackForLanguage(language);
        const langBuf = tinyPutCStr(code);
        const errPtr = x.tinyasr_alloc(512);
        let sessionPtr = 0;
        let errText = "";
        try {
          tinyMem()[errPtr] = 0;
          sessionPtr = x.tinyasr_session_new(modelPtr, langBuf[0], x.tinyasr_clock(), TINYASR_BEAM, 0, errPtr, 512);
          errText = tinyReadCStr(errPtr);
        } finally {
          tinyFree(langBuf);
          x.tinyasr_dealloc(errPtr, 512);
        }
        if (!sessionPtr) throw new Error(errText || "Could not start TinyASR streaming session");
        applyTinyContext("session", sessionPtr, event.data.context as ContextBiasPayload | undefined);
        activeStream = {
          backend: "tinyasr",
          sessionId,
          language: code,
          confirmed: "",
          pending: "",
          native: true,
          fallbackChunks: [],
          totalSamples: 0,
          tinySessionPtr: sessionPtr,
          committedWords: [],
          openWords: [],
          tailWords: [],
        };
        scope.postMessage({ id, sessionId, streaming: true, native: true, engine: "tinyasr" });
        return;
      }

      if (!WHISTLE_LANGUAGES.has(language)) throw new Error("Unsupported speech language");
      activeStream = {
        backend: "whistle",
        sessionId,
        language,
        confirmed: "",
        pending: "",
        native: hasNativeStreaming(),
        fallbackChunks: [],
        totalSamples: 0,
        tinySessionPtr: 0,
        committedWords: [],
        openWords: [],
        tailWords: [],
      };
      scope.postMessage({ id, sessionId, streaming: true, native: activeStream.native });
      return;
    }

    if (action === "stream-chunk") {
      if (!backend) throw new Error("Speech model is not loaded");
      if (!activeStream || (event.data.sessionId && event.data.sessionId !== activeStream.sessionId)) {
        throw new Error("No active speech stream");
      }
      const samples = validateSamples(event.data.samples, 30);

      if (activeStream.backend === "tinyasr") {
        const x = tinyasr!;
        const pcmPtr = x.tinyasr_alloc(samples.length * 4);
        if (!pcmPtr) { samples.fill(0); throw new Error("Could not allocate transcription memory"); }
        try {
          new Float32Array(x.memory.buffer, pcmPtr, samples.length).set(samples);
          const jsonPtr = x.tinyasr_session_push(activeStream.tinySessionPtr, pcmPtr, samples.length);
          activeStream.lastEou = undefined;
          consumeTinyStreamEvents(activeStream, tinyReadCStr(jsonPtr));
          const text = joinTokens(activeStream.confirmed, activeStream.pending);
          scope.postMessage({
            id,
            sessionId: activeStream.sessionId,
            confirmed: activeStream.confirmed,
            pending: activeStream.pending,
            text,
            ...(activeStream.lastEou !== undefined ? { eouProbability: activeStream.lastEou } : {}),
          });
        } finally {
          new Uint8Array(x.memory.buffer, pcmPtr, samples.length * 4).fill(0);
          x.tinyasr_dealloc(pcmPtr, samples.length * 4);
          samples.fill(0);
        }
        return;
      }

      if (activeStream.native) {
        let pcmPtr = 0, outPtr = 0;
        try {
          pcmPtr = engine!._malloc(samples.byteLength);
          outPtr = engine!._malloc(65536);
          if (!pcmPtr || !outPtr) throw new Error("Could not allocate transcription memory");
          engine!.HEAPU8.set(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength), pcmPtr);
          const code = engine!.ccall(
            "cactus_stream_transcribe_process",
            "number",
            ["number", "number", "string", "string", "number", "number"],
            [pcmPtr, samples.length, activeStream.language, null, outPtr, 65536],
          );
          if (code < 0) throw new Error("On-device streaming speech recognition failed");
          const parsed = JSON.parse(engine!.UTF8ToString(outPtr));
          const delta = String(parsed?.text ?? "").trim();
          const pending = String(parsed?.pending ?? "").trim();
          if (delta) activeStream.confirmed = joinTokens(activeStream.confirmed, delta);
          activeStream.pending = pending;
          const text = joinTokens(activeStream.confirmed, activeStream.pending);
          scope.postMessage({
            id,
            sessionId: activeStream.sessionId,
            confirmed: activeStream.confirmed,
            pending: activeStream.pending,
            text,
          });
        } finally {
          if (pcmPtr) { engine!.HEAPU8.fill(0, pcmPtr, pcmPtr + samples.byteLength); engine!._free(pcmPtr); }
          if (outPtr) { engine!.HEAPU8.fill(0, outPtr, outPtr + 65536); engine!._free(outPtr); }
          samples.fill(0);
        }
      } else {
        const cap = 16_000 * 30;
        const remaining = cap - activeStream.totalSamples;
        if (remaining > 0) {
          const take = samples.length <= remaining ? samples.slice() : samples.slice(0, remaining);
          activeStream.fallbackChunks.push(take);
          activeStream.totalSamples += take.length;
        }
        samples.fill(0);
        scope.postMessage({
          id,
          sessionId: activeStream.sessionId,
          confirmed: activeStream.confirmed,
          pending: activeStream.pending,
          text: joinTokens(activeStream.confirmed, activeStream.pending),
        });
      }
      return;
    }

    if (action === "stream-stop") {
      if (!backend) throw new Error("Speech model is not loaded");
      const current = activeStream;
      if (!current || (event.data.sessionId && event.data.sessionId !== current.sessionId)) {
        scope.postMessage({ id, text: "" });
        return;
      }
      let finalText = "";
      if (current.backend === "tinyasr") {
        finalText = stopNativeStreamSafe();
        activeStream = null;
      } else {
        activeStream = null;
        if (current.native) {
          const flushed = stopNativeStreamSafe();
          finalText = joinTokens(current.confirmed, flushed || current.pending);
        } else if (current.totalSamples > 0) {
          const merged = new Float32Array(current.totalSamples);
          let offset = 0;
          for (const chunk of current.fallbackChunks) { merged.set(chunk, offset); offset += chunk.length; chunk.fill(0); }
          finalText = runBatchTranscribe(merged, current.language);
        }
      }
      scope.postMessage({ id, sessionId: current.sessionId, text: finalText });
      return;
    }

    if (action === "stream-cancel") {
      const current = activeStream;
      if (current && (!event.data.sessionId || event.data.sessionId === current.sessionId)) {
        if (current.backend === "tinyasr" && current.tinySessionPtr && tinyasr) {
          tinyasr.tinyasr_session_free(current.tinySessionPtr);
          current.tinySessionPtr = 0;
        } else if (current.native) {
          stopNativeStreamSafe();
        }
        activeStream = null;
        for (const chunk of current.fallbackChunks) chunk.fill(0);
      }
      scope.postMessage({ id, cancelled: true });
      return;
    }

    // ── Batch transcribe / segment / ASR wake detect ──────────────────────
    if (action !== "transcribe" && action !== "detect" && action !== "transcribe-segment") throw new Error("Unknown speech action");
    if (!backend) throw new Error("Speech model is not loaded");
    const maxSeconds = action === "detect" ? 8 : action === "transcribe-segment" ? 12 : 30;
    const samples = validateSamples(event.data.samples, maxSeconds);
    const language = String(event.data.language || "");
    if (backend === "whistle" && !WHISTLE_LANGUAGES.has(language)) {
      samples.fill(0);
      throw new Error("Unsupported speech language");
    }
    if (action === "detect" && (typeof event.data.phrase !== "string" || event.data.phrase.length > 120 || !/[\p{L}\p{N}]/u.test(event.data.phrase))) {
      samples.fill(0);
      throw new Error("Invalid wake phrase");
    }
    const text = backend === "tinyasr"
      ? runTinyBatchTranscribe(samples, language, event.data.context as ContextBiasPayload | undefined)
      : runBatchTranscribe(samples, language);
    if (action === "detect") {
      const match = matchWakePhrase(text, event.data.phrase);
      // Ambient transcripts are discarded here and never sent to page callbacks.
      scope.postMessage({ id, matched: !!match, command: match?.command ?? "" });
    } else {
      scope.postMessage({ id, text });
    }
  } catch (err) {
    scope.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
  } finally { busy = false; }
};
