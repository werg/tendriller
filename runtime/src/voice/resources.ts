import type { RuntimeApi, RuntimeArtifactFeatures } from "../../../contract/index.ts";
import { RUNTIME_FEATURES, TINYASR_PACK_CATALOG, WAKEWORD_MODEL_CATALOG } from "../../resources.ts";
import type { PageVoiceConfig, TinyAsrPackDescriptor, WakeWordDescriptor, WakeWordModelConfig } from "./types";

/** Disclosures and verification use the same immutable registry as publication. */
export const SPEECH_DOWNLOAD_BYTES = RUNTIME_FEATURES.speech.total_size;
export const SPEECH_MODEL_BYTES = RUNTIME_FEATURES.speech.size;
export const SPEECH_LANGUAGES = Object.freeze([...RUNTIME_FEATURES.speech.languages]);

export const TINYASR_DOWNLOAD_BYTES = RUNTIME_FEATURES.tinyasr.total_size;
export const TINYASR_LANGUAGES = Object.freeze([...RUNTIME_FEATURES.tinyasr.languages]);
export const TINYASR_PACKS: readonly TinyAsrPackDescriptor[] = TINYASR_PACK_CATALOG;

export const WAKEWORD_ENGINE_BYTES = RUNTIME_FEATURES.wakeword.engine_size;
export const WAKEWORD_MODELS: readonly WakeWordDescriptor[] = Object.freeze(
  WAKEWORD_MODEL_CATALOG.map(({ id, label, phrase, size, sha256, threshold, debounceSec }) =>
    Object.freeze({ id, label, phrase, size, sha256, threshold, debounceSec, builtin: true }),
  ),
);

const SHA256_RE = /^[a-f0-9]{64}$/;
const MODEL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export interface ResolvedTinyAsrPack {
  readonly id: string;
  readonly name: string;
  readonly language: string;
  readonly url: string;
  readonly fallbackUrl: string | null;
  readonly sha256: string;
  readonly size: number;
  readonly hosted: boolean;
}

export interface ResolvedTinyAsrResources {
  readonly model: string;
  readonly wasm: string;
  readonly wasm_sha256: string;
  readonly wasm_size: number;
  readonly wasm_relaxed: string;
  readonly wasm_relaxed_sha256: string;
  readonly wasm_relaxed_size: number;
  readonly vad: string;
  readonly vad_sha256: string;
  readonly vad_size: number;
  readonly pack: ResolvedTinyAsrPack;
}

export interface ResolvedWakeWordModel {
  readonly id: string;
  readonly label: string;
  readonly phrase: string;
  readonly url: string;
  readonly sha256: string;
  readonly size: number;
  readonly threshold: number;
  readonly debounceSec: number;
  readonly builtin: boolean;
}

export interface ResolvedWakeWordResources {
  readonly engine: string;
  readonly version: string;
  readonly ort: {
    readonly script: string;
    readonly script_sha256: string;
    readonly script_size: number;
    readonly glue: string;
    readonly glue_sha256: string;
    readonly glue_size: number;
    readonly wasm: string;
    readonly wasm_sha256: string;
    readonly wasm_size: number;
  };
  readonly model: ResolvedWakeWordModel;
}

async function fetchResourcesJson(runtime: RuntimeApi, signal?: AbortSignal): Promise<{ features?: RuntimeArtifactFeatures }> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (signal?.aborted) controller.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, 15_000);
  try {
    const response = await fetch(runtime.assetUrl("resources.json"), { credentials: "same-origin", redirect: "error", signal: controller.signal });
    if (!response.ok) throw new Error("Speech resource metadata is unavailable. Try again or type instead.");
    const metadata = await response.json() as { features?: RuntimeArtifactFeatures };
    if (controller.signal.aborted) throw new DOMException("Speech preparation cancelled or timed out", "AbortError");
    return metadata;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

function absoluteFromBase(runtime: RuntimeApi, path: string): string {
  const base = new URL(runtime.identity.base, location.href);
  return new URL(path, base).href;
}

/**
 * Find the matching pinned TinyASR language pack and exact TinyASR language code
 * for a requested BCP-47 tag (respecting optional page-level pack selection).
 */
export function resolveTinyAsrPack(
  languageTag: string,
  config?: PageVoiceConfig,
): { pack: TinyAsrPackDescriptor; language: string } | null {
  const raw = String(languageTag || "").trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  const primary = lower.split(/[-_]/)[0] ?? "";

  const allowedIds = config?.tinyasrPacks?.length ? new Set(config.tinyasrPacks.map(id => id.toLowerCase())) : null;
  const candidates = allowedIds
    ? TINYASR_PACK_CATALOG.filter(p => allowedIds.has(p.id.toLowerCase()))
    : TINYASR_PACK_CATALOG;

  // Prefer exact code match (e.g. "zh-Hans", "zh-Hant", "ar-EG", "ja-Hira", "uz-Cyrl")
  for (const pack of candidates) {
    const exact = pack.languages.find(code => code.toLowerCase() === lower);
    if (exact) {
      return { pack, language: normalizeTinyAsrCode(exact) };
    }
  }
  // Map BCP-47 script/region aliases (e.g. zh-CN -> zh-Hans, zh-TW/zh-HK -> zh-Hant, nb/no -> no-Bokmål, nn -> no-Nynorsk)
  const alias = bcp47ToTinyAsrAlias(lower);
  if (alias) {
    for (const pack of candidates) {
      const hit = pack.languages.find(code => code.toLowerCase() === alias.toLowerCase());
      if (hit) return { pack, language: normalizeTinyAsrCode(hit) };
    }
  }
  // Fall back to primary language subtag (e.g. "en-US" -> "en", "de-DE" -> "de")
  for (const pack of candidates) {
    const primaryHit = pack.languages.find(code => code.toLowerCase() === primary);
    if (primaryHit) return { pack, language: normalizeTinyAsrCode(primaryHit) };
  }
  for (const pack of candidates) {
    const prefixHit = pack.languages.find(code => code.toLowerCase().split(/[-_]/)[0] === primary);
    if (prefixHit) return { pack, language: normalizeTinyAsrCode(prefixHit) };
  }
  return null;
}

function bcp47ToTinyAsrAlias(lower: string): string | null {
  if (lower === "zh" || lower === "zh-cn" || lower === "zh-sg" || lower.startsWith("zh-hans")) return "zh-Hans";
  if (lower === "zh-tw" || lower === "zh-hk" || lower === "zh-mo" || lower.startsWith("zh-hant")) return "zh-Hant";
  if (lower === "nb" || lower.startsWith("nb-") || lower === "no" || lower === "no-no") return "no-Bokmål";
  if (lower === "nn" || lower.startsWith("nn-")) return "no-Nynorsk";
  if (lower === "uz") return "uz-Latn";
  if (lower === "ku") return "ku-Kurmanji";
  return null;
}

function normalizeTinyAsrCode(code: string): string {
  if (code === "zh") return "zh-Hans";
  if (code === "nb" || code === "no") return "no-Bokmål";
  if (code === "nn") return "no-Nynorsk";
  if (code === "uz") return "uz-Latn";
  return code;
}

/** Validate and normalize a custom LiveKit WakeWord 2 model supplied by a page or user. */
export function validateCustomWakeModel(custom: WakeWordModelConfig): WakeWordModelConfig {
  if (!custom || typeof custom !== "object") throw new TypeError("Custom wake-word model must be an object.");
  const id = String(custom.id || "").trim();
  const label = String(custom.label || custom.phrase || id).trim();
  const phrase = String(custom.phrase || custom.label || id).trim();
  const url = String(custom.url || "").trim();
  const sha256 = String(custom.sha256 || "").trim().toLowerCase();
  if (!MODEL_ID_RE.test(id)) throw new TypeError(`Invalid wake-word model id "${id}".`);
  if (!label || label.length > 64) throw new TypeError("Wake-word model label must be 1–64 characters.");
  if (!phrase || phrase.length > 64) throw new TypeError("Wake-word model phrase must be 1–64 characters.");
  if (!url) throw new TypeError("Wake-word model requires a URL.");
  if (!SHA256_RE.test(sha256)) throw new TypeError("Wake-word model requires a pinned 64-hex SHA-256 digest.");
  const size = custom.size !== undefined ? custom.size : undefined;
  if (size !== undefined && (!Number.isSafeInteger(size) || size <= 0 || size > 67_108_864)) {
    throw new TypeError("Wake-word model size must be a positive integer up to 64 MiB.");
  }
  const threshold = custom.threshold ?? 0.5;
  if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
    throw new TypeError("Wake-word threshold must be in (0, 1].");
  }
  const debounceSec = custom.debounceSec ?? 2.0;
  if (typeof debounceSec !== "number" || !Number.isFinite(debounceSec) || debounceSec < 0 || debounceSec > 30) {
    throw new TypeError("Wake-word debounceSec must be in [0, 30].");
  }
  return Object.freeze({ id, label, phrase, url, sha256, ...(size !== undefined ? { size } : {}), threshold, debounceSec });
}

/** Return the list of available LiveKit WakeWord 2 models for a page (built-in + page custom models). */
export function listWakeWordModels(config?: PageVoiceConfig): readonly WakeWordDescriptor[] {
  const allowedBuiltins = config?.wake?.models?.length
    ? new Set(config.wake.models.map(id => id.toLowerCase()))
    : null;
  const builtins = allowedBuiltins
    ? WAKEWORD_MODELS.filter(m => allowedBuiltins.has(m.id.toLowerCase()))
    : [...WAKEWORD_MODELS];
  const byId = new Map<string, WakeWordDescriptor>(builtins.map(m => [m.id.toLowerCase(), m]));
  for (const raw of config?.wake?.customModels ?? []) {
    try {
      const valid = validateCustomWakeModel(raw);
      byId.set(valid.id.toLowerCase(), Object.freeze({
        id: valid.id,
        label: valid.label,
        phrase: valid.phrase,
        size: valid.size ?? 7_500_000,
        sha256: valid.sha256,
        threshold: valid.threshold ?? 0.5,
        debounceSec: valid.debounceSec ?? 2.0,
        builtin: false,
      }));
    } catch { /* Ignore invalid custom entry in menu listing; startWake surfaces explicit errors. */ }
  }
  return Object.freeze([...byId.values()]);
}

export async function loadSpeechResources(runtime: RuntimeApi, signal?: AbortSignal): Promise<NonNullable<RuntimeArtifactFeatures["speech"]>> {
  const metadata = await fetchResourcesJson(runtime, signal);
  const speech = metadata.features?.speech;
  const pinned = RUNTIME_FEATURES.speech;
  // Never let a remotely supplied resource list change the consented engine,
  // model size, or executable bytes. The worker verifies all three actual files.
  if (!speech || speech.model !== pinned.model || speech.url !== pinned.url || speech.sha256 !== pinned.sha256
    || speech.engine?.script !== pinned.engine.script || speech.engine.script_sha256 !== pinned.engine.script_sha256
    || speech.engine.wasm !== pinned.engine.wasm || speech.engine.wasm_sha256 !== pinned.engine.wasm_sha256
    || speech.size !== pinned.size || speech.engine.script_size !== pinned.engine.script_size
    || speech.engine.wasm_size !== pinned.engine.wasm_size || speech.total_size !== SPEECH_DOWNLOAD_BYTES) {
    throw new Error("Speech resources do not match this runtime's verified model. Reload the page or type instead.");
  }
  const absolute = (path: string) => absoluteFromBase(runtime, path);
  return {
    ...pinned,
    languages: [...pinned.languages],
    url: absolute(pinned.url),
    engine: {
      ...pinned.engine,
      script: absolute(pinned.engine.script),
      wasm: absolute(pinned.engine.wasm),
    },
  };
}

export async function loadTinyAsrResources(
  runtime: RuntimeApi,
  languageTag: string,
  config?: PageVoiceConfig,
  signal?: AbortSignal,
): Promise<ResolvedTinyAsrResources> {
  const resolved = resolveTinyAsrPack(languageTag, config);
  if (!resolved) {
    throw new Error(`TinyASR does not have an enabled language pack for "${languageTag}". Choose a supported language, switch to Whistle, or type instead.`);
  }
  const metadata = await fetchResourcesJson(runtime, signal);
  const tinyasr = metadata.features?.tinyasr;
  const pinned = RUNTIME_FEATURES.tinyasr;
  // Verify the host's resources.json pins match this runtime's immutable TinyASR WASM + VAD digests.
  // If an older host serves a resources.json without `tinyasr`, fall back to this runtime's own pinned descriptors.
  if (tinyasr) {
    if (tinyasr.model !== pinned.model
      || tinyasr.engine?.wasm !== pinned.engine.wasm || tinyasr.engine.wasm_sha256 !== pinned.engine.wasm_sha256
      || tinyasr.engine.wasm_size !== pinned.engine.wasm_size
      || tinyasr.engine.wasm_relaxed !== pinned.engine.wasm_relaxed || tinyasr.engine.wasm_relaxed_sha256 !== pinned.engine.wasm_relaxed_sha256
      || tinyasr.engine.wasm_relaxed_size !== pinned.engine.wasm_relaxed_size
      || tinyasr.engine.vad !== pinned.engine.vad || tinyasr.engine.vad_sha256 !== pinned.engine.vad_sha256
      || tinyasr.engine.vad_size !== pinned.engine.vad_size) {
      throw new Error("TinyASR resources do not match this runtime's verified binaries. Reload the page or type instead.");
    }
  }
  const absolute = (path: string) => absoluteFromBase(runtime, path);
  const customPackUrl = config?.tinyasrPackUrls?.[resolved.pack.id];
  const primaryUrl = customPackUrl ? absolute(customPackUrl) : absolute(resolved.pack.url);
  const allowRemote = config?.allowRemotePackFallback !== false;
  return {
    model: pinned.model,
    wasm: absolute(pinned.engine.wasm),
    wasm_sha256: pinned.engine.wasm_sha256,
    wasm_size: pinned.engine.wasm_size,
    wasm_relaxed: absolute(pinned.engine.wasm_relaxed),
    wasm_relaxed_sha256: pinned.engine.wasm_relaxed_sha256,
    wasm_relaxed_size: pinned.engine.wasm_relaxed_size,
    vad: absolute(pinned.engine.vad),
    vad_sha256: pinned.engine.vad_sha256,
    vad_size: pinned.engine.vad_size,
    pack: {
      id: resolved.pack.id,
      name: resolved.pack.name,
      language: resolved.language,
      url: primaryUrl,
      fallbackUrl: allowRemote ? resolved.pack.source : null,
      sha256: resolved.pack.sha256,
      size: resolved.pack.size,
      hosted: resolved.pack.hosted || Boolean(customPackUrl),
    },
  };
}

export async function loadWakeWordResources(
  runtime: RuntimeApi,
  modelId: string,
  config?: PageVoiceConfig,
  customModelOverride?: WakeWordModelConfig,
  signal?: AbortSignal,
): Promise<ResolvedWakeWordResources> {
  const metadata = await fetchResourcesJson(runtime, signal);
  const wakeword = metadata.features?.wakeword;
  const pinned = RUNTIME_FEATURES.wakeword;
  if (wakeword) {
    if (wakeword.engine !== pinned.engine || wakeword.version !== pinned.version
      || wakeword.ort?.script !== pinned.ort.script || wakeword.ort.script_sha256 !== pinned.ort.script_sha256
      || wakeword.ort.script_size !== pinned.ort.script_size
      || wakeword.ort.glue !== pinned.ort.glue || wakeword.ort.glue_sha256 !== pinned.ort.glue_sha256
      || wakeword.ort.glue_size !== pinned.ort.glue_size
      || wakeword.ort.wasm !== pinned.ort.wasm || wakeword.ort.wasm_sha256 !== pinned.ort.wasm_sha256
      || wakeword.ort.wasm_size !== pinned.ort.wasm_size) {
      throw new Error("Wake-word runtime resources do not match this runtime's verified binaries. Reload the page or type instead.");
    }
  }
  const absolute = (path: string) => absoluteFromBase(runtime, path);

  let selected: ResolvedWakeWordModel | null = null;
  if (customModelOverride) {
    const valid = validateCustomWakeModel(customModelOverride);
    selected = {
      id: valid.id,
      label: valid.label,
      phrase: valid.phrase,
      url: absolute(valid.url),
      sha256: valid.sha256,
      size: valid.size ?? 0,
      threshold: valid.threshold ?? 0.5,
      debounceSec: valid.debounceSec ?? 2.0,
      builtin: false,
    };
  } else {
    const customFromConfig = config?.wake?.customModels?.find(m => m.id.toLowerCase() === modelId.toLowerCase());
    if (customFromConfig) {
      const valid = validateCustomWakeModel(customFromConfig);
      selected = {
        id: valid.id,
        label: valid.label,
        phrase: valid.phrase,
        url: absolute(valid.url),
        sha256: valid.sha256,
        size: valid.size ?? 0,
        threshold: valid.threshold ?? 0.5,
        debounceSec: valid.debounceSec ?? 2.0,
        builtin: false,
      };
    } else {
      const builtin = WAKEWORD_MODEL_CATALOG.find(
        m => m.id.toLowerCase() === modelId.toLowerCase() || m.phrase.toLowerCase() === modelId.toLowerCase(),
      );
      if (builtin) {
        selected = {
          id: builtin.id,
          label: builtin.label,
          phrase: builtin.phrase,
          url: absolute(builtin.url),
          sha256: builtin.sha256,
          size: builtin.size,
          threshold: builtin.threshold,
          debounceSec: builtin.debounceSec,
          builtin: true,
        };
      }
    }
  }
  if (!selected) {
    throw new Error(`Unknown LiveKit WakeWord 2 model "${modelId}". Choose a phrase from the menu or supply a custom verified .onnx model.`);
  }
  return {
    engine: pinned.engine,
    version: pinned.version,
    ort: {
      script: absolute(pinned.ort.script),
      script_sha256: pinned.ort.script_sha256,
      script_size: pinned.ort.script_size,
      glue: absolute(pinned.ort.glue),
      glue_sha256: pinned.ort.glue_sha256,
      glue_size: pinned.ort.glue_size,
      wasm: absolute(pinned.ort.wasm),
      wasm_sha256: pinned.ort.wasm_sha256,
      wasm_size: pinned.ort.wasm_size,
    },
    model: selected,
  };
}

/** What the speech worker answers a request with: the members its action fills. */
export interface SpeechReply {
  text?: string;
  matched?: boolean;
  command?: string;
  confirmed?: string;
  pending?: string;
  streaming?: boolean;
  native?: boolean;
  eouProbability?: number;
  engine?: "tinyasr" | "whistle";
}
