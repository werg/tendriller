/// <reference path="../web-apis.d.ts" />
// Pluggable on-device ASR engine abstraction & catalog.
// Default engine: Telegram TinyASR v10 (pure Rust WASM + Silero VAD + EOU, 75 languages, streaming + second-pass).
// Lightweight option: Streaming Cactus Whistle v4 (18.2 MB, 7 EU langs, single-thread WASM).
// Optional zero-download accelerator: Browser-local SpeechRecognition (processLocally: true, desktop only).
import type { RuntimeApi } from "../../../contract/index.ts";
import {
  loadSpeechResources,
  loadTinyAsrResources,
  resolveTinyAsrPack,
  SPEECH_DOWNLOAD_BYTES,
  SPEECH_LANGUAGES,
  TINYASR_DOWNLOAD_BYTES,
  TINYASR_LANGUAGES,
} from "./resources";
import { getSharedSpeechWorker, type SharedSpeechWorker } from "./shared-worker";
import type { AsrEngineDescriptor, AsrEngineId, PageVoiceConfig } from "./types";
export type { AsrEngineDescriptor, AsrEngineId } from "./types";

export const SPEECH_ENGINE_CATALOG: readonly AsrEngineDescriptor[] = Object.freeze([
  Object.freeze({
    id: "tinyasr",
    label: "Telegram TinyASR (on-device Rust WASM, streaming + Silero VAD, 75 languages)",
    streaming: true,
    downloadBytes: TINYASR_DOWNLOAD_BYTES,
    languages: TINYASR_LANGUAGES,
  }),
  Object.freeze({
    id: "whistle",
    label: "Cactus Whistle v4 (lightweight 18.2 MB WASM, 7 EU languages)",
    streaming: true,
    downloadBytes: SPEECH_DOWNLOAD_BYTES,
    languages: SPEECH_LANGUAGES,
  }),
  Object.freeze({
    id: "browser-local",
    label: "Browser on-device recognition (processLocally, zero download)",
    streaming: true,
    downloadBytes: 0,
    languages: SPEECH_LANGUAGES,
    requiresProcessLocally: true,
  }),
]);

export class UnsupportedLanguageError extends Error {
  readonly code = "UNSUPPORTED_SPEECH_LANGUAGE";
  readonly requested: string;
  readonly supported: readonly string[];

  constructor(requested: string, supported: readonly string[] = TINYASR_LANGUAGES) {
    super(`Speech language "${requested}" is not supported on-device (supported: ${supported.slice(0, 12).join(", ")}${supported.length > 12 ? ", …" : ""}). Choose a supported language or type instead.`);
    this.name = "UnsupportedLanguageError";
    this.requested = requested;
    this.supported = supported;
  }
}

/**
 * Resolve which concrete on-device WASM ASR engine to use ("tinyasr" or "whistle").
 * "auto" defaults to TinyASR when a pack covers the language, falling back to Whistle if configured packs omit it.
 */
export function selectAsrEngine(
  requestedEngine: AsrEngineId | undefined,
  languageTag: string,
  config?: PageVoiceConfig,
): "tinyasr" | "whistle" {
  const effective = requestedEngine && requestedEngine !== "auto"
    ? requestedEngine
    : (config?.asr && config.asr !== "auto" ? config.asr : "auto");
  if (effective === "whistle") return "whistle";
  if (effective === "tinyasr") return "tinyasr";
  if (resolveTinyAsrPack(languageTag, config)) return "tinyasr";
  const primary = (languageTag.split("-")[0] ?? "").toLowerCase();
  if (SPEECH_LANGUAGES.includes(primary)) return "whistle";
  return "tinyasr";
}

/**
 * Normalize and validate a requested BCP-47 speech language tag against the active ASR engine's languages.
 * Never silently falls back to English when an explicit unsupported tag is passed,
 * unless `fallbackLanguage` is explicitly provided by the caller.
 */
export function resolveSpeechLanguage(
  requested?: string | null,
  options: { fallbackLanguage?: string; engine?: AsrEngineId; voiceConfig?: PageVoiceConfig } = {},
): string {
  const raw = (requested || (typeof navigator !== "undefined" && navigator.language) || "en-US").trim();
  const primary = raw.split("-")[0]?.toLowerCase() || "";
  const engine = options.engine ?? options.voiceConfig?.asr ?? "auto";

  if (engine === "whistle" || engine === "browser-local") {
    if (SPEECH_LANGUAGES.includes(primary)) return primary;
    if (options.fallbackLanguage) {
      const fb = options.fallbackLanguage.split("-")[0]?.toLowerCase() || "";
      if (SPEECH_LANGUAGES.includes(fb)) return fb;
    }
    throw new UnsupportedLanguageError(raw || primary || "unknown", SPEECH_LANGUAGES);
  }

  const tinyHit = resolveTinyAsrPack(raw, options.voiceConfig);
  if (tinyHit) return tinyHit.language;
  if (engine === "auto" && SPEECH_LANGUAGES.includes(primary)) return primary;
  if (options.fallbackLanguage) {
    const fbHit = resolveTinyAsrPack(options.fallbackLanguage, options.voiceConfig);
    if (fbHit) return fbHit.language;
    const fbPrimary = options.fallbackLanguage.split("-")[0]?.toLowerCase() || "";
    if (engine === "auto" && SPEECH_LANGUAGES.includes(fbPrimary)) return fbPrimary;
  }
  throw new UnsupportedLanguageError(raw || primary || "unknown", TINYASR_LANGUAGES);
}

/** The tag to recognize: the requested one, or the caller's fallback when no engine covers it. Throws when neither is supported. */
export function supportedSpeechTag(
  requested: string,
  options: { fallbackLanguage?: string; engine?: AsrEngineId; voiceConfig?: PageVoiceConfig } = {},
): string {
  try {
    resolveSpeechLanguage(requested, { engine: options.engine, voiceConfig: options.voiceConfig });
    return requested;
  } catch (error) {
    if (!options.fallbackLanguage) throw error;
    resolveSpeechLanguage(options.fallbackLanguage, { engine: options.engine, voiceConfig: options.voiceConfig });
    return options.fallbackLanguage;
  }
}

export interface OpenSpeechEngine {
  readonly worker: SharedSpeechWorker;
  /** The language code this engine's worker calls take. */
  readonly language: string;
  release(): void;
}

/** Hold the tab's shared worker for a backend with the language's verified model loaded. Release it when done. */
export async function openSpeechEngine(
  runtime: RuntimeApi,
  backend: "tinyasr" | "whistle",
  languageTag: string,
  options: { voiceConfig?: PageVoiceConfig; signal?: AbortSignal; onProgress?: (text: string) => void } = {},
): Promise<OpenSpeechEngine> {
  const { voiceConfig, signal, onProgress } = options;
  const workerUrl = runtime.assetUrl("voice-worker.js");
  const hold = async (worker: SharedSpeechWorker, language: string, init: () => Promise<void>): Promise<OpenSpeechEngine> => {
    const release = worker.retain();
    try { await init(); }
    catch (error) { release(); throw error; }
    return { worker, language, release };
  };
  if (backend === "tinyasr") {
    const tiny = await loadTinyAsrResources(runtime, languageTag, voiceConfig, signal);
    const worker = getSharedSpeechWorker(workerUrl, tiny.wasm_sha256, backend);
    return hold(worker, tiny.pack.language, () => worker.ensureInitTinyAsr(tiny, { onProgress, signal }));
  }
  const language = resolveSpeechLanguage(languageTag, { engine: backend, voiceConfig });
  const speech = await loadSpeechResources(runtime, signal);
  const worker = getSharedSpeechWorker(workerUrl, speech.sha256, backend);
  return hold(worker, language, () => worker.ensureInit(speech, { onProgress, signal }));
}

type LocalSpeechRecognitionCtor = PageSpeechRecognitionConstructor;

function getLocalSpeechRecognitionCtor(): LocalSpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const ctor = window.SpeechRecognition;
  if (!ctor || typeof ctor.available !== "function") return null;
  return ctor;
}

/**
 * Checks whether the browser supports strictly local (`processLocally: true`) SpeechRecognition
 * for the requested language without any cloud audio upload.
 */
export async function isBrowserLocalAvailable(language: string): Promise<boolean> {
  const Ctor = getLocalSpeechRecognitionCtor();
  if (!Ctor?.available) return false;
  try {
    const status = await Ctor.available({ langs: [language], processLocally: true });
    return status === "available";
  } catch {
    return false;
  }
}

export interface BrowserLocalSession {
  stop(): void;
  cancel(): void;
}

/**
 * Starts a strictly on-device (`processLocally = true`) browser SpeechRecognition stream.
 * Never falls back to cloud recognition.
 */
export function startBrowserLocalStream(options: {
  language: string;
  onPartial: (partial: { confirmed: string; pending: string; text: string }) => void;
  onFinal: (text: string) => void;
  onError: (error: Error) => void;
}): BrowserLocalSession {
  const Ctor = getLocalSpeechRecognitionCtor();
  if (!Ctor) throw new Error("Browser on-device SpeechRecognition (processLocally) is unavailable.");
  const rec = new Ctor();
  rec.lang = options.language;
  rec.continuous = true;
  rec.interimResults = true;
  rec.processLocally = true;
  if (rec.processLocally !== true) {
    throw new Error("Browser refused strictly local speech recognition (processLocally).");
  }

  let confirmed = "";
  let pending = "";
  let settled = false;
  let cancelled = false;

  rec.onresult = (event) => {
    if (settled || cancelled) return;
    let nextConfirmed = "";
    let nextPending = "";
    for (let i = 0; i < (event.results?.length ?? 0); i++) {
      const result = event.results![i];
      if (!result) continue;
      const transcript = String(result[0]?.transcript ?? "").trim();
      if (!transcript) continue;
      if (result.isFinal) nextConfirmed = nextConfirmed ? `${nextConfirmed} ${transcript}` : transcript;
      else nextPending = nextPending ? `${nextPending} ${transcript}` : transcript;
    }
    confirmed = nextConfirmed;
    pending = nextPending;
    const text = [confirmed, pending].filter(Boolean).join(" ").trim();
    options.onPartial({ confirmed, pending, text });
  };

  rec.onerror = (event) => {
    if (settled || cancelled) return;
    settled = true;
    const code = String(event?.error || "recognition-error");
    options.onError(new Error(`On-device browser recognition failed (${code}).`));
  };

  rec.onend = () => {
    if (settled || cancelled) return;
    settled = true;
    const finalText = [confirmed, pending].filter(Boolean).join(" ").trim();
    options.onFinal(finalText);
  };

  rec.start();

  return {
    stop() {
      if (settled || cancelled) return;
      try { rec.stop(); } catch {
        settled = true;
        options.onFinal([confirmed, pending].filter(Boolean).join(" ").trim());
      }
    },
    cancel() {
      if (settled || cancelled) return;
      cancelled = true;
      settled = true;
      try { rec.abort(); } catch { /* ignore */ }
    },
  };
}
