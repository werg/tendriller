/** Optional voice & on-device ASR contract. Application presentation remains page-owned. */
import type { RuntimeApi } from "../../../contract/index.ts";
export interface VoicePreferences {
  /** Session permission, never persisted or synchronized between tabs. */
  audio: boolean; language: string | null; voice: "browser" | "neural";
  /** Selection only; listening never resumes automatically. */
  wakePhrase: string; wakeMode: "model" | "local" | "browser";
}
export interface VoicePreferencesApi {
  get(): VoicePreferences; update(patch: Partial<VoicePreferences>): void;
  on(listener: (preferences: VoicePreferences) => void): () => void; dispose(): void;
}
export interface SpeechStatus { enabled: boolean; state: "idle" | "loading" | "ready" | "error"; message: string }
export interface SpeechOutput {
  readonly status: SpeechStatus; readonly speaking: boolean;
  stop(): void; enable(): Promise<void>; disable(): void; speak(text: string): void; dispose(): void;
}

export type AsrEngineId = "auto" | "whistle" | "browser-local";

export interface AsrEngineDescriptor {
  readonly id: Exclude<AsrEngineId, "auto">;
  readonly label: string;
  readonly streaming: boolean;
  readonly downloadBytes: number;
  readonly languages: readonly string[];
  readonly requiresProcessLocally?: boolean;
}

export interface SpeechStreamPartial {
  readonly confirmed: string;
  readonly pending: string;
  readonly text: string;
}

export type TranscriptEvent =
  | {
    readonly type: "status";
    readonly state: "loading" | "listening" | "finalizing" | "idle" | "error";
    readonly message?: string;
    readonly engine?: Exclude<AsrEngineId, "auto">;
  }
  | { readonly type: "level"; readonly value: number }
  | { readonly type: "partial"; readonly confirmed: string; readonly pending: string; readonly text: string }
  | { readonly type: "final"; readonly text: string; readonly language: string; readonly startedAtMs: number; readonly endedAtMs: number };

export interface DictationOptions {
  /** BCP-47 language tag (e.g. "en-US", "de"). Defaults to navigator.language. */
  readonly language?: string;
  /** Optional explicit fallback language if `language` is unsupported (never silently defaults without this). */
  readonly fallbackLanguage?: string;
  /** ASR engine preference: "auto" (default Whistle streaming), "whistle", or "browser-local" (zero-download processLocally). */
  readonly engine?: AsrEngineId;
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
  /** Sample rate when passing raw Float32Array PCM samples (defaults to 16000). */
  sampleRate?: number;
  /** Optional model download / verification progress updates. */
  onProgress?: (status: string) => void;
  signal?: AbortSignal;
}

export type WakeMode = "model" | "local" | "browser";
export type WakeState = "off" | "starting" | "loading" | "listening" | "transcribing" | "detected" | "command" | "restarting" | "paused" | "error";

/** What `createVoice` returns: one page's voice input and spoken output. */
export interface VoiceAdapter {
  readonly consentMode: VoiceConsentMode;
  readonly outputStatus: { engine: "neural" | "browser"; state: SpeechStatus["state"]; message: string };
  readonly muted: boolean;
  readonly speaking: boolean;
  readonly listening: boolean;
  readonly microphoneActive: boolean;
  readonly wakeStatus: { state: WakeState; message: string; phrase: string; mode: WakeMode };
  readonly captureStatus: { state: string; message: string };
  readonly settings: { language: string; wakePhrase: string; wakeMode: WakeMode };
  enableOutput(engine?: "browser" | "neural"): Promise<boolean>;
  mute(): void;
  speak(text: string): void;
  stop(): void;
  stopWake(): void;
  language(tag: string): void;
  prepareCapture(): Promise<void>;
  startCapture(): Promise<void>;
  finishCapture(): void;
  cancelCapture(): void;
  startWake(settings: { phrase: string; mode: WakeMode }): Promise<boolean>;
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
  microphone?: boolean;
  speaking?: boolean;
  /** True only when spoken playback ended naturally, never on Stop, mute or errors. */
  completed?: boolean;
}

export interface VoiceOptions {
  /**
   * "auto": immediate consent (browser permission prompt is consent; default when `consent` is omitted).
   * "session": ask once per purpose/engine per visible session (default when `consent` is provided).
   * "prompt": call `consent` before every start.
   */
  consentMode?: VoiceConsentMode;
  consent?(request: Readonly<VoiceConsent>): boolean | Promise<boolean>;
  transcript(text: string): void;
  /** Optional live streaming partial updates while speaking (confirmed + pending tail). */
  partial?(partial: SpeechStreamPartial): void;
  status?(status: VoiceStatus): void;
  /** Normalized 0..1 live microphone RMS level while recording. */
  level?(level: number): void;
  /** Automatically enable spoken output ("browser" | "neural" | true for "browser") when consent allows. */
  autoOutput?: boolean | "browser" | "neural";
  /** Optional Media Session metadata & play handler for lock-screen / headphone controls while speaking. */
  mediaSession?: SpeechMediaSessionOptions;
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
  setLanguage(tag: string): void;
  dispose(): void;
}

/** Optional, shared presentation for local voice input and spoken output. */
export interface VoiceControlsOptions {
  container?: HTMLElement;
  transcript?(text: string): void | Promise<void>;
  language?: string;
  phrase?: string;
  /**
   * "auto": immediate 1-tap recording (browser permission is consent).
   * "session": confirm once per session per purpose (default; zero per-utterance popups).
   * "prompt": confirm every time before starting.
   */
  consentMode?: VoiceConsentMode;
  /** When true and `transcript` is provided, sends recognized speech directly instead of holding in draft. */
  autoSend?: boolean;
  /** Expose spoken reply controls (browser/neural TTS + Stop speaking). Defaults to true. */
  output?: boolean;
  /** Automatically enable spoken replies ("browser" | "neural" | true). */
  autoOutput?: boolean | "browser" | "neural";
}

export interface VoiceModule {
  readonly SPEECH_DOWNLOAD_BYTES: number;
  readonly SPEECH_MODEL_BYTES: number;
  readonly SPEECH_LANGUAGES: readonly string[];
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
  resolveSpeechLanguage(requested?: string | null, options?: { fallbackLanguage?: string }): string;
  matchWakePhrase(transcript: string, phrase: string): { command: string } | null;
}
