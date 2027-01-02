/** Optional voice & on-device ASR contract. Application presentation remains page-owned. */
import type { RuntimeApi } from "../../../contract/index.ts";
export type BargeInMode = "off" | "wake" | "speech" | "auto";
export type VoiceOutputEngine = "browser" | "fast" | "neural";

export interface VoiceInterruptEvent {
  readonly reason: "user_speech" | "wake" | "user_stop";
  readonly spokenText: string;
}

export interface SpeechOutputStream {
  /** True while this stream has not been aborted or finished. */
  readonly active: boolean;
  /** Sanitized spoken text emitted so far by this stream. */
  readonly spokenText: string;
  /** Push an incremental text delta into the speech stream. */
  push(delta: string): void;
  /** Update from a full-text snapshot (extracts newly appended suffix). */
  update(fullText: string): void;
  /** Signal no more text will arrive and flush any trailing words. */
  end(): void;
  /** Immediately interrupt and discard any pending or playing audio for this stream. */
  abort(): void;
}

export interface VoicePreferences {
  /** Session permission, never persisted or synchronized between tabs. */
  audio: boolean; language: string | null; voice: VoiceOutputEngine;
  /** Selection only; listening never resumes automatically. */
  wakePhrase: string; wakeMode: WakeMode;
  /** Selected LiveKit WakeWord 2 model id (e.g. "hey_jarvis", "hey_livekit", or custom model id), or null for custom ASR phrase. */
  wakeModel?: string | null;
  /** Preferred on-device ASR engine ("auto" defaults to TinyASR, "whistle" keeps lightweight 18 MB Whistle). */
  asrEngine?: AsrEngineId;
  /** Allow user speech to interrupt (barge in on) active spoken replies. */
  bargeIn?: boolean;
}
export interface VoicePreferencesApi {
  get(): VoicePreferences; update(patch: Partial<VoicePreferences>): void;
  on(listener: (preferences: VoicePreferences) => void): () => void; dispose(): void;
}
export interface SpeechStatus { enabled: boolean; engine?: VoiceOutputEngine; state: "idle" | "loading" | "ready" | "error"; message: string }
export interface SpeechOutput {
  readonly status: SpeechStatus; readonly speaking: boolean;
  /** Normalized 0..1 instantaneous playback level (used by barge-in echo guard). */
  readonly outputLevel: number;
  /** Rolling window of recently spoken text (used by barge-in self-echo guard). */
  readonly recentSpoken: string;
  stop(): void;
  /** Click-free interruption: smoothly fades out and cancels current speech, emitting `interrupted: true`. */
  interrupt(): void;
  /** Soft-duck output gain while verifying potential user speech onset (true = ducked, false = full volume). */
  setDucking(ducked: boolean): void;
  enable(engine?: Exclude<VoiceOutputEngine, "browser">): Promise<void>; disable(): void;
  speak(text: string): void;
  /** Open a streaming speech session that speaks incoming text deltas progressively with gapless audio scheduling. */
  beginStream(): SpeechOutputStream;
  dispose(): void;
}

export type AsrEngineId = "auto" | "tinyasr" | "whistle" | "browser-local";

export interface AsrEngineDescriptor {
  readonly id: Exclude<AsrEngineId, "auto">;
  readonly label: string;
  readonly streaming: boolean;
  readonly downloadBytes: number;
  readonly languages: readonly string[];
  readonly requiresProcessLocally?: boolean;
}

export interface TinyAsrPackDescriptor {
  readonly id: string;
  readonly name: string;
  readonly file: string;
  readonly languages: readonly string[];
  readonly size: number;
  readonly sha256: string;
  readonly url: string;
  readonly source: string;
  readonly hosted: boolean;
}

export interface WakeWordModelConfig {
  readonly id: string;
  readonly label: string;
  readonly phrase: string;
  /** Relative or absolute URL to a LiveKit WakeWord 2 streaming `.onnx` model. */
  readonly url: string;
  /** Required 64-hex SHA-256 digest verified before model execution. */
  readonly sha256: string;
  readonly size?: number;
  /** Detection threshold in (0, 1] (default 0.5). */
  readonly threshold?: number;
  /** Minimum seconds between consecutive detections (default 2.0). */
  readonly debounceSec?: number;
}

export interface WakeWordDescriptor {
  readonly id: string;
  readonly label: string;
  readonly phrase: string;
  readonly size: number;
  readonly sha256: string;
  readonly threshold: number;
  readonly debounceSec: number;
  readonly builtin: boolean;
}

export interface SpeechContextBias {
  readonly title?: string;
  readonly description?: string;
  readonly caption?: string;
  /** Extra terms (e.g. agent @handles or domain vocabulary) appended to biasing context. */
  readonly terms?: readonly string[];
  readonly score?: number;
}

/**
 * Page-level voice configuration supplied by the agent/author creating the page
 * (via `tendril.json` `"voice"`, `window.tendril.chat.configure({ voice })`, or `createVoice`).
 */
export interface PageVoiceConfig {
  /** Default on-device ASR engine: "auto" (TinyASR default), "tinyasr", "whistle" (18 MB lightweight), or "browser-local". */
  readonly asr?: AsrEngineId;
  /** Default BCP-47 language tag (e.g. "en-US", "de-DE", "ja"). */
  readonly defaultLanguage?: string;
  /** Subset of languages this page exposes in its language menu (empty/omitted = defaults + configured packs). */
  readonly languages?: readonly string[];
  /** TinyASR pack IDs to enable/expose for this page (e.g. ["en-es-it-pt", "fr-de", "ja"]). */
  readonly tinyasrPacks?: readonly string[];
  /** Optional custom same-origin URLs for specific TinyASR pack IDs (e.g. bundled with the page). */
  readonly tinyasrPackUrls?: Readonly<Record<string, string>>;
  /** Allow verified fallback fetch from pinned HuggingFace URLs when a configured pack is not mirrored in host R2 (default true). */
  readonly allowRemotePackFallback?: boolean;
  /** Optional TinyASR context biasing (page title, agent handles, domain terms). */
  readonly context?: SpeechContextBias;
  /** Wake-word menu configuration (LiveKit WakeWord 2 models + optional custom ASR phrase fallback). */
  readonly wake?: {
    /** Default wake mode: "wakeword" (LiveKit WakeWord 2) or "model" (ASR phrase spotting). */
    readonly defaultMode?: WakeMode;
    /** Default wake model ID from built-in or customModels (e.g. "hey_jarvis", "hey_livekit", "hey_tendril"). */
    readonly defaultModel?: string;
    /** Restrict built-in LiveKit WakeWord 2 models shown in the menu (default: all built-in models). */
    readonly models?: readonly string[];
    /** Additional custom-trained LiveKit WakeWord 2 `.onnx` models for this page. */
    readonly customModels?: readonly WakeWordModelConfig[];
    /** Whether to also offer custom typed-phrase ASR wake matching in the menu (default true). */
    readonly allowCustomAsrPhrase?: boolean;
  };
}

export interface SpeechStreamPartial {
  readonly confirmed: string;
  readonly pending: string;
  readonly text: string;
  /** Neural end-of-turn probability when supported by the ASR engine (e.g. TinyASR eou_head). */
  readonly eouProbability?: number;
}

export type TranscriptEvent =
  | {
    readonly type: "status";
    readonly state: "loading" | "listening" | "finalizing" | "idle" | "error";
    readonly message?: string;
    readonly engine?: Exclude<AsrEngineId, "auto">;
  }
  | { readonly type: "level"; readonly value: number }
  | { readonly type: "partial"; readonly confirmed: string; readonly pending: string; readonly text: string; readonly eouProbability?: number }
  | { readonly type: "final"; readonly text: string; readonly language: string; readonly startedAtMs: number; readonly endedAtMs: number };

export interface DictationOptions {
  /** BCP-47 language tag (e.g. "en-US", "de"). Defaults to navigator.language. */
  readonly language?: string;
  /** Optional explicit fallback language if `language` is unsupported (never silently defaults without this). */
  readonly fallbackLanguage?: string;
  /** ASR engine preference: "auto" (default TinyASR streaming), "tinyasr", "whistle" (lightweight 18 MB), or "browser-local". */
  readonly engine?: AsrEngineId;
  /** Optional page voice configuration (TinyASR pack URLs, remote fallback policy, context biasing). */
  readonly voiceConfig?: PageVoiceConfig;
  /** Optional TinyASR context biasing for improved recognition of domain names / handles. */
  readonly context?: SpeechContextBias;
  /** Optional existing MediaStream (e.g. WebRTC call track) for continuous segment dictation without getUserMedia. */
  readonly stream?: MediaStream;
  /** AbortSignal to cancel dictation cleanly. */
  readonly signal?: AbortSignal;
}

export interface DictationStream extends AsyncIterable<TranscriptEvent> {
  /** Gracefully finish recording, flush pending words, emit `final`, and close the stream. */
  stop(): void;
  /** Immediately abort recording and close the stream without emitting `final`. */
  cancel(): void;
}

export interface TranscribeAudioOptions {
  /** BCP-47 language tag (e.g. "en-US", "de"). Defaults to navigator.language. */
  language?: string;
  /** Optional explicit fallback language if `language` is unsupported. */
  fallbackLanguage?: string;
  /** ASR engine preference: "auto" (default TinyASR), "tinyasr", or "whistle". */
  engine?: Exclude<AsrEngineId, "browser-local">;
  /** Optional page voice configuration (TinyASR pack URLs, remote fallback policy). */
  voiceConfig?: PageVoiceConfig;
  /** Optional TinyASR context biasing. */
  context?: SpeechContextBias;
  /** Sample rate when passing raw Float32Array PCM samples (defaults to 16000). */
  sampleRate?: number;
  /** Optional model download / verification progress updates. */
  onProgress?: (status: string) => void;
  signal?: AbortSignal;
}

export type WakeMode = "wakeword" | "model" | "local" | "browser";
export type WakeState = "off" | "starting" | "loading" | "listening" | "transcribing" | "detected" | "command" | "restarting" | "paused" | "error";

export interface StartWakeSettings {
  phrase: string;
  mode: WakeMode;
  /** LiveKit WakeWord 2 model ID (required/used when mode is "wakeword"). */
  modelId?: string;
  /** Optional custom LiveKit WakeWord 2 model descriptor for one-off use. */
  customModel?: WakeWordModelConfig;
  /** Optional override for detection threshold in (0, 1]. */
  threshold?: number;
}

/** What `createVoice` returns: one page's voice input and spoken output. */
export interface VoiceAdapter {
  readonly consentMode: VoiceConsentMode;
  readonly outputStatus: { engine: VoiceOutputEngine; state: SpeechStatus["state"]; message: string };
  readonly muted: boolean;
  readonly speaking: boolean;
  readonly listening: boolean;
  /** True from `startCapture` until its text, error or cancellation: preparing, recording or transcribing. */
  readonly capturing: boolean;
  readonly microphoneActive: boolean;
  readonly wakeStatus: { state: WakeState; message: string; phrase: string; mode: WakeMode; modelId?: string | null };
  readonly captureStatus: { state: string; message: string };
  readonly settings: { language: string; wakePhrase: string; wakeMode: WakeMode; wakeModel: string | null; asrEngine: AsrEngineId };
  enableOutput(engine?: VoiceOutputEngine): Promise<boolean>;
  mute(): void;
  speak(text: string): void;
  /** Open a progressive speech stream for live streaming chat replies (uses PhononTTS streaming when neural is active). */
  beginSpeechStream(): SpeechOutputStream | null;
  /** Immediately interrupt spoken output (click-free fade-out) and notify `onInterrupt`. */
  interruptOutput(reason?: "user_speech" | "wake" | "user_stop"): void;
  stop(): void;
  stopWake(): void;
  language(tag: string): void;
  setAsrEngine(engine: AsrEngineId): void;
  setBargeIn(mode: BargeInMode): void;
  prepareCapture(): Promise<void>;
  startCapture(options?: { seedPcm?: Float32Array; stream?: MediaStream | null; autoFinishOnEou?: boolean }): Promise<void>;
  /** Stop recording and transcribe it. Before recording has begun, this cancels the capture. */
  finishCapture(): void;
  cancelCapture(): void;
  startWake(settings: StartWakeSettings): Promise<boolean>;
  localAvailability(): Promise<string>;
  installLocalLanguage(): Promise<boolean>;
  revokeConsent(): void;
  dispose(): void;
}

/** What `mountVoiceControls` returns. */
export interface VoiceControls {
  readonly voice: VoiceAdapter;
  readonly element: HTMLElement;
  speak(text: string): void;
  mute(): void;
  dispose(): void;
}

export type VoiceConsentMode = "auto" | "session" | "prompt";

export interface VoiceConsent {
  purpose: "output" | "transcription" | "wake";
  engine: string;
  description: string;
  phrase?: string;
  language?: string;
  downloadBytes?: number;
  maxSessionMs?: number;
}

export interface VoiceStatus {
  kind: "output" | "capture" | "wake";
  state: string;
  message?: string;
  /** Whether this adapter's microphone is open, for whichever purpose. */
  microphone?: boolean;
  speaking?: boolean;
  /** True only when spoken playback ended naturally, never on Stop, mute or errors. */
  completed?: boolean;
  /** True when spoken output was interrupted by user speech, wake word, or explicit stop. */
  interrupted?: boolean;
  /** True while spoken output is soft-ducked during speech-onset verification. */
  ducked?: boolean;
}

export interface VoiceOptions {
  /**
   * "auto": immediate consent (browser permission prompt is consent; default when `consent` is omitted).
   * "session": ask once per purpose/engine per visible session (default when `consent` is provided).
   * "prompt": call `consent` before every start.
   */
  consentMode?: VoiceConsentMode;
  consent?(request: Readonly<VoiceConsent>): boolean | Promise<boolean>;
  /** Speak and listen in this language, without changing the one saved for the page. `language()` then changes only this adapter's. */
  language?: string;
  transcript(text: string): void;
  /** Optional live streaming partial updates while speaking (confirmed + pending tail). */
  partial?(partial: SpeechStreamPartial): void;
  status?(status: VoiceStatus): void;
  /** Normalized 0..1 live microphone RMS level while recording. */
  level?(level: number): void;
  /** Automatically enable spoken output ("browser" | "fast" | "neural" | true for "browser") when consent allows. */
  autoOutput?: boolean | VoiceOutputEngine;
  /**
   * Barge-in mode during spoken output:
   * - "off" (default on raw createVoice): stop microphone before speaking.
   * - "wake": keep wake-word listening active during playback so the wake phrase interrupts.
   * - "speech": monitor consented AEC mic with two-stage soft-duck + echo guard to interrupt on user speech.
   * - "auto": both wake-word and speech barge-in during consented voice turns.
   */
  bargeIn?: BargeInMode;
  /** Called whenever spoken output is interrupted (by user speech, wake word, or explicit interrupt). */
  onInterrupt?(event: VoiceInterruptEvent): void;
  /** Optional Media Session metadata & play handler for lock-screen / headphone controls while speaking. */
  mediaSession?: SpeechMediaSessionOptions;
  /** Optional page-level voice configuration (ASR engine, TinyASR language packs, LiveKit WakeWord 2 models, context biasing). */
  voiceConfig?: PageVoiceConfig;
}

export interface SpeechMediaSessionOptions {
  title?: string;
  artist?: string;
  artworkUrl?: string;
  onPlay?: () => void;
}

export interface BindDictationOptions {
  /** Existing button to bind. If omitted, a button is not auto-inserted; caller can trigger via returned handle. */
  button?: HTMLButtonElement;
  /** How transcripts populate an input/textarea target (default "append"). */
  mode?: "append" | "replace";
  language?: string;
  /** Optional ASR engine preference ("auto" | "tinyasr" | "whistle" | "browser-local"). */
  engine?: AsrEngineId;
  /** Optional page voice configuration. */
  voiceConfig?: PageVoiceConfig;
  /** Support press-and-hold on the bound button in addition to tap-to-toggle (default true). */
  holdToTalk?: boolean;
  /** Optional live streaming partial callback while speaking. */
  onPartial?: (partial: SpeechStreamPartial) => void;
  onTranscript?: (text: string) => void;
  onStatus?: (status: VoiceStatus) => void;
  onLevel?: (level: number) => void;
  onError?: (message: string) => void;
}

export interface DictationBinding {
  readonly state: "idle" | "working" | "recording" | "error";
  start(): Promise<void>;
  stop(): void;
  cancel(): void;
  toggle(): void;
  setLanguage(tag: string): void;
  dispose(): void;
}

export interface StreamTranscriptSegment {
  readonly utteranceId: string;
  readonly text: string;
  readonly startedAtMs: number;
  readonly endedAtMs: number;
  readonly language: string;
  readonly droppedSegments: number;
}

export interface StreamTranscriberStatus {
  readonly state: "idle" | "loading" | "active" | "paused" | "error" | "disposed";
  readonly message: string;
  readonly droppedSegments: number;
}

export interface StreamTranscriberOptions {
  readonly stream: MediaStream;
  readonly language?: string;
  /** ASR engine preference: "auto" (default TinyASR), "tinyasr", or "whistle". */
  readonly engine?: Exclude<AsrEngineId, "browser-local">;
  readonly voiceConfig?: PageVoiceConfig;
  readonly maxSegmentMs?: number;
  readonly silenceMs?: number;
  readonly maxQueuedSegments?: number;
  /** Keep transcribing while tab is backgrounded during an active call (default: false = keep running). */
  readonly stopOnHidden?: boolean;
  /** Optional custom transcription function (useful for tests or alternate local engines). */
  readonly transcribe?: (input: { samples: Float32Array; language: string; signal: AbortSignal }) => Promise<string>;
  readonly onSegment: (segment: StreamTranscriptSegment) => void;
  readonly onLevel?: (level: number) => void;
  readonly onStatus?: (status: StreamTranscriberStatus) => void;
}

export interface StreamTranscriber {
  readonly status: StreamTranscriberStatus;
  start(): Promise<void>;
  pause(): void;
  resume(): void;
  flush(): void;
  /** Flush the current segment, wait for everything heard to be transcribed, then dispose. */
  finish(): Promise<void>;
  setLanguage(tag: string): void;
  dispose(): void;
}

/** Optional, shared presentation for local voice input and spoken output. */
export interface VoiceControlsOptions {
  container?: HTMLElement;
  transcript?(text: string): void | Promise<void>;
  language?: string;
  phrase?: string;
  /** Optional LiveKit WakeWord 2 model ID (e.g. "hey_jarvis", "hey_livekit", or custom). */
  wakeModel?: string;
  /** Optional page-level voice configuration. */
  voiceConfig?: PageVoiceConfig;
  /**
   * "auto": immediate 1-tap recording (browser permission is consent).
   * "session": confirm once per session per purpose (default; zero per-utterance popups).
   * "prompt": confirm every time before starting.
   */
  consentMode?: VoiceConsentMode;
  /** When true and `transcript` is provided, sends recognized speech directly instead of holding in draft. */
  autoSend?: boolean;
  /** Expose spoken reply controls (browser/fast/neural TTS + Stop speaking). Defaults to true. */
  output?: boolean;
  /** Automatically enable spoken replies ("browser" | "fast" | "neural" | true). */
  autoOutput?: boolean | VoiceOutputEngine;
}

export interface VoiceModule {
  readonly SPEECH_DOWNLOAD_BYTES: number;
  readonly SPEECH_MODEL_BYTES: number;
  readonly SPEECH_LANGUAGES: readonly string[];
  readonly TINYASR_DOWNLOAD_BYTES: number;
  readonly TINYASR_PACKS: readonly TinyAsrPackDescriptor[];
  readonly WAKEWORD_ENGINE_BYTES: number;
  readonly WAKEWORD_MODELS: readonly WakeWordDescriptor[];
  readonly SPEECH_ENGINE_CATALOG: readonly AsrEngineDescriptor[];
  dictate(runtime: RuntimeApi, options?: DictationOptions): DictationStream;
  transcribeAudio(runtime: RuntimeApi, audio: Blob | ArrayBuffer | AudioBuffer | Float32Array, options?: TranscribeAudioOptions): Promise<{ text: string; language: string; durationMs: number }>;
  bindDictation(runtime: RuntimeApi, target: HTMLTextAreaElement | HTMLInputElement | ((text: string) => void), options?: BindDictationOptions): DictationBinding;
  createVoice(runtime: RuntimeApi, options: VoiceOptions): VoiceAdapter;
  createStreamTranscriber(runtime: RuntimeApi, options: StreamTranscriberOptions): StreamTranscriber;
  mountVoiceControls(runtime: RuntimeApi, options?: VoiceControlsOptions): VoiceControls;
  decodeAudioToPcm16k(input: Blob | ArrayBuffer | AudioBuffer | Float32Array, sampleRate?: number): Promise<Float32Array>;
  classifyCaptureError(error: unknown, stage: "model" | "microphone_permission" | "recorder" | "transcription", permissionState?: string | null): string;
  isBrowserLocalAvailable(language: string): Promise<boolean>;
  resolveSpeechLanguage(requested?: string | null, options?: { fallbackLanguage?: string; engine?: AsrEngineId }): string;
  resolveTinyAsrPack(language: string, config?: PageVoiceConfig): { pack: TinyAsrPackDescriptor; language: string } | null;
  listWakeWordModels(config?: PageVoiceConfig): readonly WakeWordDescriptor[];
  matchWakePhrase(transcript: string, phrase: string): { command: string } | null;
}
