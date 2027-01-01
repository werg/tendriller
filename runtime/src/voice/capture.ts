// Push-to-talk recording and in-browser streaming Cactus Whistle transcription.
// Uses direct 16 kHz PCM capture via AudioWorklet with live streaming partials when supported,
// with MediaRecorder for browsers where AudioWorklet fails to initialize.
import type { RuntimeArtifactFeatures } from "../../../contract/index.ts";
import { mediaRequestSettled } from "../sensors";
import { SPEECH_LANGUAGES, type ResolvedTinyAsrResources } from "./resources";
import { decodeAudioToPcm16k, type SharedSpeechWorker, type SpeechStreamHandle, type SpeechStreamPartial } from "./shared-worker";
import type { SpeechReply } from "./resources";
import type { SpeechContextBias } from "./types";

export interface SpeechCaptureExtraOptions {
  /** When provided, initializes TinyASR (and loads the active language's pack) instead of Whistle. */
  loadTinyAsr?: (languageTag: string, signal?: AbortSignal) => Promise<ResolvedTinyAsrResources>;
  /** Optional TinyASR context biasing (page title, agent handles, domain terms). */
  getContext?: () => SpeechContextBias | undefined;
}

export type CaptureMode = "local" | null;
export type CaptureStage = "model" | "microphone_permission" | "recorder" | "transcription";

const STREAM_CHUNK_SAMPLES = 8_000; // 500 ms @ 16 kHz per streaming pass

/** Produce an actionable, user-safe message distinguishing OS/browser permission denial, policy, device, and stage failures. */
export function classifyCaptureError(error: unknown, stage: CaptureStage, permissionState?: string | null): string {
  const name = (error && typeof error === "object" && "name" in error && typeof (error as { name?: unknown }).name === "string")
    ? (error as { name: string }).name : "";
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";

  if (stage === "microphone_permission") {
    if (name === "NotAllowedError" || name === "PermissionDeniedError") {
      if (permissionState === "denied") {
        return "Microphone access is blocked for this site or browser (NotAllowedError). Allow microphone permission in your browser site settings and device app permissions, then try again or type instead.";
      }
      return "Microphone permission was not granted (NotAllowedError). If no prompt appeared, check that your browser is allowed to use the microphone in your device/OS app permissions and site settings, or type instead.";
    }
    if (name === "SecurityError") {
      return "Microphone capture requires a secure HTTPS context or is blocked by browser/device policy (SecurityError). You can type instead.";
    }
    if (name === "NotFoundError" || name === "DevicesNotFoundError") {
      return "No microphone was found on this device (NotFoundError). Connect a microphone or type instead.";
    }
    if (name === "NotReadableError" || name === "TrackStartError") {
      return "The microphone is busy or blocked by another app or device privacy switch (NotReadableError). Close other apps using the mic and try again, or type instead.";
    }
    if (name === "OverconstrainedError") {
      return "This device's microphone could not match the requested audio settings (OverconstrainedError). You can type instead.";
    }
    if (name === "AbortError") {
      return "Microphone request was interrupted before recording started (AbortError). Tap the microphone to try again, or type instead.";
    }
    if (raw) return `Microphone could not start${name ? ` (${name})` : ""}: ${raw}`;
    return "Microphone unavailable. Check browser and device microphone permissions, or type instead.";
  }

  if (stage === "recorder") {
    return `Recording could not start${name ? ` (${name})` : ""}. Check your microphone and try again, or type instead.`;
  }

  if (raw) return raw;
  return "Microphone unavailable. You can type instead.";
}

async function probeMicrophonePermissionState(): Promise<string | null> {
  try {
    const query = navigator.permissions?.query;
    if (typeof query !== "function") return null;
    const result = await Promise.race([
      query.call(navigator.permissions, { name: "microphone" as PermissionName }),
      new Promise<null>(resolve => setTimeout(() => resolve(null), 250)),
    ]);
    return result && typeof result.state === "string" ? result.state : null;
  } catch {
    return null;
  }
}

export interface CaptureHandlers {
  onConsent(): Promise<boolean>;
  onInterim(text: string): void;
  onPartial?(partial: SpeechStreamPartial): void;
  onFinal(text: string): void;
  onState(listening: boolean): void;
  onError(message: string): void;
  onLevel?(level: number): void;
}

export class SpeechCapture {
  readonly mode: CaptureMode;
  listening = false;
  /** Pending getUserMedia cannot be aborted; retain ownership until this settles. */
  microphoneSettled: Promise<void> = Promise.resolve();
  private recorder: MediaRecorder | null = null;
  private stream: MediaStream | null = null;
  private worker: Worker | null = null;
  private ready: Promise<void> | null = null;
  private prepared = false;
  private loadingGeneration = 0;
  private nextId = 0;
  private pending = new Map<number, { resolve: (value: SpeechReply) => void; reject: (error: Error) => void }>();
  private cancelled = false;
  private starting = false;
  private requesting = false;
  private cancelStart: (() => void) | null = null;
  private processing = false;
  private processingSession = 0;
  private session = 0;
  private maxTimer: ReturnType<typeof setTimeout> | null = null;
  private finishTimer: ReturnType<typeof setTimeout> | null = null;
  private flushResolve: (() => void) | null = null;
  private consented = false;
  private disposed = false;
  private offTracks: (() => void) | null = null;
  private meterTimer: ReturnType<typeof setInterval> | null = null;
  private meterContext: AudioContext | null = null;
  private pcmContext: AudioContext | null = null;
  private pcmNode: AudioWorkletNode | null = null;
  private pcmSource: MediaStreamAudioSourceNode | null = null;
  private pcmChunks: Float32Array[] = [];
  private pcmTotalSamples = 0;
  private pcmActive = false;
  private streamHandle: SpeechStreamHandle | null = null;
  private streamPendingChunks: Float32Array[] = [];
  private streamPendingSamples = 0;
  private streamPushTail: Promise<void> = Promise.resolve();
  private autoFinishOnEou = false;
  private eouSilenceTimer: ReturnType<typeof setTimeout> | null = null;
  private sawAutoFinishSpeech = false;
  private autoFinishLatestText = "";
  private sharedRelease: (() => void) | null = null;
  private initAbort: AbortController | null = null;
  private transcribeAbort: AbortController | null = null;

  private h: CaptureHandlers;
  private lang: () => string;
  private base: string;
  private speech: RuntimeArtifactFeatures["speech"];
  private workletUrl?: string;
  private sharedWorker?: SharedSpeechWorker;
  private extra?: SpeechCaptureExtraOptions;
  private resolvedTinyLang: string | null = null;
  private loadedTinyLangTag: string | null = null;

  constructor(h: CaptureHandlers, lang: () => string,
    base: string, speech: RuntimeArtifactFeatures["speech"],
    workletUrl?: string, sharedWorker?: SharedSpeechWorker,
    extra?: SpeechCaptureExtraOptions) {
    this.h = h;
    this.lang = lang;
    this.base = base;
    this.speech = speech;
    this.workletUrl = workletUrl;
    this.sharedWorker = sharedWorker;
    this.extra = extra;
    const hasAudioWorklet = !!workletUrl && typeof AudioContext !== "undefined" && typeof AudioWorkletNode !== "undefined";
    const hasMediaRecorder = typeof MediaRecorder !== "undefined" && !!window.OfflineAudioContext;
    const hasModel = !!speech || !!extra?.loadTinyAsr;
    this.mode = hasModel && !!navigator.mediaDevices?.getUserMedia && (hasAudioWorklet || hasMediaRecorder) && !!window.Worker ? "local" : null;
  }

  get microphoneActive(): boolean { return this.listening; }
  get busy(): boolean { return this.starting || this.requesting || !!this.recorder || this.pcmActive || this.processing; }

  private missingCapabilities(): string[] {
    const missing: string[] = [];
    if (!this.speech && !this.extra?.loadTinyAsr) missing.push("on-device speech model");
    if (!navigator.mediaDevices?.getUserMedia) missing.push("microphone capture");
    const hasWorklet = !!this.workletUrl && typeof AudioContext !== "undefined" && typeof AudioWorkletNode !== "undefined";
    if (!hasWorklet) {
      if (typeof AudioWorkletNode === "undefined") missing.push("AudioWorklet");
      if (typeof MediaRecorder === "undefined") missing.push("MediaRecorder");
      if (!window.OfflineAudioContext) missing.push("OfflineAudioContext");
    }
    if (!window.Worker) missing.push("Web Workers");
    return missing;
  }

  private call(action: string, payload: Record<string, unknown> = {}, transfer: Transferable[] = []): Promise<SpeechReply> {
    if (!this.worker) return Promise.reject(new Error("Speech worker unavailable"));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.failWorker(new Error("Speech worker timed out")), action === "init" ? 120000 : 30000);
      this.pending.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      try { this.worker!.postMessage({ id, action, ...payload }, transfer); }
      catch (error) { this.pending.get(id)?.reject(error instanceof Error ? error : new Error(String(error))); this.pending.delete(id); }
    });
  }

  private failWorker(error: Error): void {
    ++this.loadingGeneration;
    this.worker?.terminate(); this.worker = null; this.ready = null; this.prepared = false;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  private load(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("Speech capture is disposed"));
    if (this.ready) return this.ready;
    const generation = ++this.loadingGeneration;
    const current = () => !this.disposed && generation === this.loadingGeneration;
    const task = (async () => {
      if (!this.speech && !this.extra?.loadTinyAsr) throw new Error("Speech transcription is unavailable in this environment.");
      if (!this.consented) {
        if (!await this.h.onConsent()) throw new Error("Speech setup cancelled. You can type instead.");
        if (!current()) throw new Error(this.disposed ? "Speech capture is disposed" : "Speech setup cancelled");
        this.consented = true;
      }
      if (!current()) throw new Error(this.disposed ? "Speech capture is disposed" : "Speech setup cancelled");
      if (this.sharedWorker) {
        if (!this.sharedRelease) this.sharedRelease = this.sharedWorker.retain();
        const ac = new AbortController();
        this.initAbort = ac;
        try {
          if (this.extra?.loadTinyAsr) {
            const langTag = this.lang();
            const tiny = await this.extra.loadTinyAsr(langTag, ac.signal);
            if (!current()) throw new Error("Speech setup cancelled");
            this.resolvedTinyLang = tiny.pack.language;
            await this.sharedWorker.ensureInitTinyAsr(tiny, {
              onProgress: text => { if (current()) this.h.onInterim(text); },
              signal: ac.signal,
            });
            this.loadedTinyLangTag = langTag;
          } else {
            await this.sharedWorker.ensureInit(this.speech!, {
              onProgress: text => { if (current()) this.h.onInterim(text); },
              signal: ac.signal,
            });
          }
        } finally {
          if (this.initAbort === ac) this.initAbort = null;
        }
        if (!current()) throw new Error("Speech setup cancelled");
        this.prepared = true;
        return;
      }
      const worker = this.worker = new Worker(new URL("voice-worker.js", new URL(this.base, location.href)).href);
      worker.onmessage = (event: MessageEvent) => {
        if (this.worker !== worker || !current()) return;
        const { id, error, progress, ...result } = event.data ?? {};
        if (progress) { this.h.onInterim(progress); return; }
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        if (error) pending.reject(new Error(error));
        else pending.resolve(result);
      };
      worker.onerror = (event: ErrorEvent) => {
        if (this.worker !== worker) return;
        const detail = event?.message ? ` (${event.message})` : "";
        this.failWorker(new Error(`Speech worker failed${detail}`));
        if (this.listening) { this.cancel(); this.h.onError(`Speech worker failed${detail}. The microphone is stopped; try again or type instead.`); }
      };
      if (!this.speech) throw new Error("Speech transcription is unavailable in this environment.");
      this.h.onInterim("Downloading private speech model…");
      await this.call("init", { engine: this.speech.engine, modelUrl: new URL(this.speech.url, new URL(this.base, location.href)).href,
        modelSha256: this.speech.sha256, modelSize: this.speech.size });
      if (!current()) throw new Error("Speech setup cancelled");
      this.prepared = true;
    })();
    const pending = task.catch(error => {
      if (this.ready === pending) { this.worker?.terminate(); this.worker = null; this.ready = null; this.prepared = false; }
      throw error;
    });
    this.ready = pending;
    return pending;
  }

  /** Warm transcription without opening the microphone. */
  async prepare(): Promise<void> {
    if (!this.mode) {
      const missing = this.missingCapabilities();
      const detail = missing.length ? ` (missing ${missing.join(", ")})` : "";
      throw new Error(`On-device speech capture is unavailable in this browser${detail}. You can type instead.`);
    }
    await this.load();
  }

  async start(options?: { seedPcm?: Float32Array; stream?: MediaStream | null; autoFinishOnEou?: boolean }): Promise<void> {
    const handoffStream = options?.stream && options.stream.getAudioTracks().some(t => t.readyState === "live")
      ? options.stream
      : null;
    const stopUnusedHandoff = () => {
      if (handoffStream && this.stream !== handoffStream) {
        handoffStream.getTracks().forEach(t => t.stop());
      }
    };
    if (this.disposed || this.recorder || this.pcmActive || this.starting || this.requesting) {
      stopUnusedHandoff();
      return;
    }
    if (!this.mode) {
      stopUnusedHandoff();
      const missing = this.missingCapabilities();
      this.h.onError(`On-device speech capture is unavailable in this browser${missing.length ? ` (missing ${missing.join(", ")})` : ""}. You can type instead.`);
      return;
    }
    if (this.processing) {
      stopUnusedHandoff();
      this.h.onError("Transcription is still in progress. Wait or cancel it before recording again.");
      return;
    }
    this.starting = true;
    const session = ++this.session;
    this.cancelled = false;
    this.autoFinishOnEou = options?.autoFinishOnEou === true;
    this.sawAutoFinishSpeech = Boolean(options?.seedPcm?.length);
    this.autoFinishLatestText = "";
    const seedPcm = options?.seedPcm && options.seedPcm.length > 0 ? options.seedPcm : null;
    const cancelled = new Promise<void>(resolve => { this.cancelStart = resolve; });
    let permissionTimer: ReturnType<typeof setTimeout> | null = null;
    let stage: CaptureStage = "model";
    try {
      let language = this.lang().split("-")[0]!.toLowerCase();
      if (!this.extra?.loadTinyAsr) {
        if (!SPEECH_LANGUAGES.includes(language)) throw new Error("Speech currently supports English, German, French, Spanish, Italian, Dutch and Polish. Choose one in page settings or type instead.");
      }
      await Promise.race([this.load(), cancelled]);
      if (this.cancelled || session !== this.session) return;
      if (this.extra?.loadTinyAsr && this.sharedWorker) {
        const currentTag = this.lang();
        if (this.loadedTinyLangTag !== currentTag) {
          // Ensure the newly selected language's TinyASR pack is loaded (supports runtime language switching).
          const tiny = await this.extra.loadTinyAsr(currentTag);
          if (this.cancelled || session !== this.session) return;
          this.resolvedTinyLang = tiny.pack.language;
          await this.sharedWorker.ensureInitTinyAsr(tiny, {
            onProgress: text => { if (!this.cancelled && session === this.session) this.h.onInterim(text); },
          });
          this.loadedTinyLangTag = currentTag;
        }
        language = this.resolvedTinyLang ?? language;
        if (this.cancelled || session !== this.session) return;
      }
      if (!handoffStream) this.h.onInterim("Waiting for microphone permission…");
      if (this.cancelled || session !== this.session) { stopUnusedHandoff(); return; }
      stage = "microphone_permission";
      const media = handoffStream
        ? Promise.resolve(handoffStream)
        : navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
      this.requesting = true;
      const opening = media.then(async stream => {
        if (this.cancelled || session !== this.session || this.disposed) { stream.getTracks().forEach(track => track.stop()); return; }
        stage = "recorder";
        this.stream = stream;
        try {
          const tracks = stream.getAudioTracks?.() || stream.getTracks();
          if (!tracks.length || tracks.every(track => track.readyState === "ended")) throw new Error("No active microphone track was provided.");
          const interrupted = () => {
            if (session !== this.session || this.stream !== stream) return;
            this.cancel();
            this.h.onError("Microphone access was interrupted. Check your device and tap the microphone to try again.");
          };
          for (const track of tracks) {
            track.addEventListener?.("ended", interrupted);
            track.addEventListener?.("mute", interrupted);
          }
          this.offTracks = () => {
            for (const track of tracks) {
              track.removeEventListener?.("ended", interrupted);
              track.removeEventListener?.("mute", interrupted);
            }
          };

          // Prefer direct 16 kHz PCM capture via AudioWorklet with live streaming partials.
          const startedPcm = await this.tryStartPcmCapture(stream, session, language, seedPcm);
          if (this.cancelled || session !== this.session || this.disposed) {
            this.releaseStream();
            return;
          }
          if (!startedPcm) {
            const chunks: Blob[] = [];
            let bytes = 0;
            const rec = new MediaRecorder(stream);
            this.recorder = rec;
            rec.ondataavailable = event => {
              if (session !== this.session || this.cancelled) return;
              bytes += event.data.size;
              if (bytes > 16 * 1024 * 1024) { this.cancel(); this.h.onError("Recording exceeded its memory limit. Try a shorter utterance."); return; }
              if (event.data.size) chunks.push(event.data);
            };
            rec.onerror = interrupted;
            rec.onstop = () => { void this.finish(new Blob(chunks, { type: rec.mimeType }), session, rec, stream); };
            rec.start(1000);
            this.startMeter(stream);
          }
          this.listening = true;
          this.h.onState(true);
          this.h.onInterim("");
          // Streaming sessions support longer dictation (2 minutes); batch capture stays bounded at 30s.
          this.maxTimer = setTimeout(() => this.stop(), this.streamHandle?.native ? 120_000 : 30_000);
        } catch (error) {
          this.releaseStream(); this.recorder = null;
          throw error;
        }
      });
      this.microphoneSettled = Promise.all([mediaRequestSettled(media), opening.catch(() => {})]).then(() => { this.requesting = false; });
      const permissionDeadline = new Promise<void>(resolve => {
        permissionTimer = setTimeout(() => {
          if (session === this.session) {
            this.cancel();
            this.h.onError("Microphone permission request timed out. Dismiss the browser prompt before starting again.");
          }
          resolve();
        }, 30_000);
      });
      await Promise.race([opening, cancelled, permissionDeadline]);
    } catch (error) {
      stopUnusedHandoff();
      this.releaseStream(); this.recorder = null;
      if (!this.cancelled && session === this.session) {
        const perm = stage === "microphone_permission" ? await probeMicrophonePermissionState() : null;
        if (!this.cancelled && session === this.session) {
          this.h.onError(classifyCaptureError(error, stage, perm));
        }
      }
    } finally {
      if (this.cancelled || session !== this.session) stopUnusedHandoff();
      if (permissionTimer !== null) clearTimeout(permissionTimer);
      this.starting = false;
      this.cancelStart = null;
    }
  }

  private clearTimers(): void {
    if (this.maxTimer !== null) clearTimeout(this.maxTimer);
    if (this.finishTimer !== null) clearTimeout(this.finishTimer);
    if (this.eouSilenceTimer !== null) clearTimeout(this.eouSilenceTimer);
    this.maxTimer = null; this.finishTimer = null; this.eouSilenceTimer = null;
  }

  private armAutoFinishSilence(session: number): void {
    if (!this.autoFinishOnEou) return;
    if (this.eouSilenceTimer !== null) clearTimeout(this.eouSilenceTimer);
    this.eouSilenceTimer = setTimeout(() => {
      this.eouSilenceTimer = null;
      if (this.listening && !this.cancelled && session === this.session) {
        this.stop();
      }
    }, 1_450);
  }

  private startMeter(stream: MediaStream): void {
    this.stopMeter();
    if (!this.h.onLevel || typeof AudioContext === "undefined") return;
    try {
      const ctx = new AudioContext();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const samples = new Uint8Array(analyser.fftSize);
      this.meterContext = ctx;
      this.meterTimer = setInterval(() => {
        if (!this.listening) return;
        analyser.getByteTimeDomainData(samples);
        let sum = 0;
        for (let i = 0; i < samples.length; i++) {
          const v = (samples[i]! - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / samples.length);
        const level = Math.min(1, Math.max(0, (rms - 0.01) * 4));
        try { this.h.onLevel?.(level); } catch { /* ignore meter listener errors */ }
      }, 65);
    } catch {
      this.stopMeter();
    }
  }

  private stopMeter(): void {
    if (this.meterTimer !== null) { clearInterval(this.meterTimer); this.meterTimer = null; }
    if (this.meterContext) { void this.meterContext.close().catch(() => {}); this.meterContext = null; }
    try { this.h.onLevel?.(0); } catch { /* ignore */ }
  }

  private flushStreamBuffer(session: number): void {
    const handle = this.streamHandle;
    if (!handle || !this.streamPendingSamples) return;
    const chunks = this.streamPendingChunks;
    const total = this.streamPendingSamples;
    this.streamPendingChunks = [];
    this.streamPendingSamples = 0;
    const merged = new Float32Array(total);
    let offset = 0;
    for (const c of chunks) { merged.set(c, offset); offset += c.length; }
    this.streamPushTail = this.streamPushTail.then(async () => {
      if (this.cancelled || session !== this.session || this.streamHandle !== handle) return;
      try {
        const partial = await handle.push(merged);
        if (this.cancelled || session !== this.session) return;
        if (partial.text) {
          this.sawAutoFinishSpeech = true;
          this.autoFinishLatestText = partial.text;
          this.h.onPartial?.(partial);
          this.h.onInterim(partial.text);
          if (this.autoFinishOnEou) this.armAutoFinishSilence(session);
        }
        if (this.autoFinishOnEou && this.sawAutoFinishSpeech && this.autoFinishLatestText && typeof partial.eouProbability === "number" && partial.eouProbability > 0.5) {
          this.stop();
        }
      } catch { /* Non-fatal chunk error; stop() will finalize or report. */ }
    });
  }

  private async tryStartPcmCapture(stream: MediaStream, session: number, language: string, seedPcm: Float32Array | null = null): Promise<boolean> {
    if (!this.workletUrl || typeof AudioContext === "undefined" || typeof AudioWorkletNode === "undefined") return false;
    let ctx: AudioContext | null = null;
    try {
      ctx = new AudioContext();
      if (!ctx.audioWorklet) { void ctx.close().catch(() => {}); return false; }
      await ctx.audioWorklet.addModule(this.workletUrl);
      if (this.cancelled || session !== this.session || this.disposed) {
        void ctx.close().catch(() => {});
        return true;
      }
      if (ctx.state === "suspended") await ctx.resume().catch(() => {});
      const source = ctx.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(ctx, "tendriller-voice-pcm", {
        numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: "explicit",
      });
      this.pcmChunks = [];
      this.pcmTotalSamples = 0;
      this.streamPendingChunks = [];
      this.streamPendingSamples = 0;
      this.streamPushTail = Promise.resolve();
      this.streamHandle = null;

      if (this.sharedWorker?.supportsStreaming) {
        try {
          const handle = await this.sharedWorker.startStream(language, { context: this.extra?.getContext?.() });
          if (!this.cancelled && session === this.session && !this.disposed) {
            this.streamHandle = handle;
          } else {
            void handle.cancel();
            void ctx.close().catch(() => {});
            return true;
          }
        } catch {
          this.streamHandle = null;
        }
      }

      const maxSamples = this.streamHandle?.native ? 16_000 * 120 : 16_000 * 30;
      // Pre-seed barge-in pre-roll audio so the user's opening syllable is never clipped.
      if (seedPcm && seedPcm.length > 0) {
        const take = seedPcm.length <= maxSamples ? seedPcm : seedPcm.subarray(seedPcm.length - maxSamples);
        this.pcmTotalSamples += take.length;
        if (this.streamHandle?.native) {
          this.streamPendingChunks.push(take);
          this.streamPendingSamples += take.length;
          if (this.streamPendingSamples >= STREAM_CHUNK_SAMPLES) {
            this.flushStreamBuffer(session);
          }
        } else {
          this.pcmChunks.push(take);
        }
        if (this.autoFinishOnEou) this.armAutoFinishSilence(session);
      }
      node.port.onmessage = (event: MessageEvent) => {
        if (session !== this.session || this.cancelled) return;
        const msg = event.data;
        if (msg?.type === "capture-flushed") {
          const resolve = this.flushResolve;
          this.flushResolve = null;
          resolve?.();
          return;
        }
        if (msg?.type === "pcm" && msg.samples && typeof msg.samples.byteLength === "number") {
          const chunk = new Float32Array(msg.samples);
          const remaining = maxSamples - this.pcmTotalSamples;
          if (remaining > 0) {
            const take = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
            this.pcmTotalSamples += take.length;
            if (this.streamHandle?.native) {
              this.streamPendingChunks.push(take);
              this.streamPendingSamples += take.length;
              if (this.streamPendingSamples >= STREAM_CHUNK_SAMPLES) {
                this.flushStreamBuffer(session);
              }
            } else {
              this.pcmChunks.push(take);
            }
          }
          if (typeof msg.level === "number") {
            try { this.h.onLevel?.(msg.level); } catch { /* ignore */ }
          }
          if (this.pcmTotalSamples >= maxSamples && this.pcmActive) this.stop();
        } else if (msg?.type === "level" && typeof msg.level === "number") {
          try { this.h.onLevel?.(msg.level); } catch { /* ignore */ }
        }
      };
      source.connect(node);
      node.connect(ctx.destination);
      node.port.postMessage({ type: "capture", sequence: session, enabled: true });
      this.pcmContext = ctx;
      this.pcmSource = source;
      this.pcmNode = node;
      this.pcmActive = true;
      return true;
    } catch {
      try { void ctx?.close().catch(() => {}); } catch {}
      const opened = this.streamHandle;
      this.streamHandle = null;
      if (opened) void opened.cancel();
      this.streamPendingChunks = []; this.streamPendingSamples = 0;
      this.teardownPcm();
      return false;
    }
  }

  private teardownPcm(): void {
    this.pcmActive = false;
    const resolve = this.flushResolve;
    this.flushResolve = null;
    resolve?.();
    try { this.pcmNode?.port.postMessage({ type: "close" }); } catch {}
    try { this.pcmSource?.disconnect(); } catch {}
    try { this.pcmNode?.disconnect(); } catch {}
    this.pcmSource = null;
    this.pcmNode = null;
    if (this.pcmContext) {
      void this.pcmContext.close().catch(() => {});
      this.pcmContext = null;
    }
  }

  private releaseStream(): void {
    this.stopMeter();
    this.teardownPcm();
    this.offTracks?.(); this.offTracks = null;
    this.stream?.getTracks().forEach(track => track.stop()); this.stream = null;
    if (this.listening) { this.listening = false; this.h.onState(false); }
  }

  stop(): void {
    if (this.pcmActive) {
      const session = this.session;
      this.clearTimers();
      this.pcmActive = false;
      this.processing = true; this.processingSession = session;
      const flushed = new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          if (this.flushResolve === done) this.flushResolve = null;
          resolve();
        }, 45);
        const done = () => { clearTimeout(timer); resolve(); };
        this.flushResolve = done;
      });
      try { this.pcmNode?.port.postMessage({ type: "capture", sequence: session, enabled: false }); } catch {}
      void flushed.then(async () => {
        const handle = this.streamHandle;
        const chunks = this.pcmChunks;
        const total = this.pcmTotalSamples;
        this.pcmChunks = [];
        this.pcmTotalSamples = 0;
        if (handle?.native) {
          this.flushStreamBuffer(session);
        }
        this.releaseStream();
        if (this.cancelled || session !== this.session) return;
        if (handle?.native) {
          await this.finalizeNativeStream(handle, total, session);
          return;
        }
        const merged = new Float32Array(total);
        let offset = 0;
        for (const c of chunks) { merged.set(c, offset); offset += c.length; }
        void this.transcribePcm(merged, session);
      });
      return;
    }
    if (this.processing) return;
    const rec = this.recorder;
    if (!rec) { this.cancel(); return; }
    this.clearTimers();
    this.processing = true; this.processingSession = this.session;
    try { if (rec.state !== "inactive") rec.stop(); }
    catch { this.cancel(); this.h.onError("Recording could not be completed. Try again or type instead."); return; }
    // Never wait for MediaRecorder.onstop to turn the microphone off.
    this.releaseStream();
    if (this.recorder === rec) {
      this.finishTimer = setTimeout(() => {
        if (this.recorder !== rec) return;
        this.cancel(); this.h.onError("Recording did not finish. The microphone is stopped; try again.");
      }, 5_000);
    }
  }

  private async finalizeNativeStream(handle: SpeechStreamHandle, totalSamples: number, session: number): Promise<void> {
    if (!totalSamples) {
      if (this.streamHandle === handle) this.streamHandle = null;
      void handle.cancel();
      this.processing = false;
      this.h.onError("No audio was recorded. Try again or type instead.");
      return;
    }
    this.processing = true; this.processingSession = session;
    const ac = new AbortController();
    this.transcribeAbort = ac;
    try {
      // The queued pushes check `streamHandle`, so it stays set until the last chunk is in.
      await this.streamPushTail;
      if (this.cancelled || session !== this.session) { void handle.cancel(); return; }
      this.streamHandle = null;
      const text = await handle.stop({ signal: ac.signal });
      if (this.cancelled || session !== this.session) return;
      if (text) this.h.onFinal(text);
      else this.h.onError("I didn't catch that. Try again or type instead.");
    } catch (error) {
      const detail = error instanceof Error && error.message ? `: ${error.message}` : "";
      if (!this.cancelled && session === this.session) this.h.onError(`On-device transcription failed${detail}. You can type instead.`);
    } finally {
      if (this.transcribeAbort === ac) this.transcribeAbort = null;
      if (this.processingSession === session) this.processing = false;
      if (session === this.session) this.h.onInterim("");
    }
  }

  cancel(): void {
    ++this.session; this.cancelled = true; this.cancelStart?.();
    this.clearTimers();
    this.pcmChunks = []; this.pcmTotalSamples = 0;
    this.streamPendingChunks = []; this.streamPendingSamples = 0;
    const activeStream = this.streamHandle;
    this.streamHandle = null;
    if (activeStream) void activeStream.cancel();
    const recorder = this.recorder; this.recorder = null;
    try { if (recorder && recorder.state !== "inactive") recorder.stop(); } catch { /* All tracks are stopped below. */ }
    this.releaseStream();
    if (this.sharedWorker) {
      if (!this.prepared) {
        ++this.loadingGeneration;
        this.ready = null;
        this.initAbort?.abort();
        this.initAbort = null;
      }
      if (this.processing) {
        this.transcribeAbort?.abort();
        this.transcribeAbort = null;
      }
    } else if (!this.prepared || this.processing) {
      this.failWorker(new Error("Speech capture cancelled"));
    }
    this.processing = false;
    this.h.onInterim("");
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancel();
    if (this.sharedWorker) {
      this.initAbort?.abort();
      this.initAbort = null;
      this.transcribeAbort?.abort();
      this.transcribeAbort = null;
      this.ready = null;
      this.prepared = false;
      this.sharedRelease?.();
      this.sharedRelease = null;
    } else {
      this.failWorker(new Error("Speech capture disposed"));
    }
  }

  private async transcribePcm(samples: Float32Array, session: number): Promise<void> {
    if (this.cancelled || session !== this.session) return;
    if (!samples.length) {
      this.processing = false;
      this.h.onError("No audio was recorded. Try again or type instead.");
      return;
    }
    this.processing = true; this.processingSession = session;
    this.h.onInterim("Transcribing on this device…");
    try {
      const language = this.resolvedTinyLang ?? this.lang().split("-")[0]!.toLowerCase();
      let text = "";
      if (this.sharedWorker) {
        const ac = new AbortController();
        this.transcribeAbort = ac;
        try {
          text = await this.sharedWorker.transcribe(samples, language, { signal: ac.signal, context: this.extra?.getContext?.() });
        } finally {
          if (this.transcribeAbort === ac) this.transcribeAbort = null;
        }
      } else {
        const copy = new Float32Array(samples);
        const result = await this.call("transcribe", { samples: copy.buffer, language }, [copy.buffer]);
        text = String(result?.text ?? "").trim();
      }
      if (this.cancelled || session !== this.session) return;
      if (text) this.h.onFinal(text);
      else this.h.onError("I didn't catch that. Try again or type instead.");
    } catch (error) {
      const detail = error instanceof Error && error.message ? `: ${error.message}` : "";
      if (!this.cancelled && session === this.session) this.h.onError(`On-device transcription failed${detail}. You can type instead.`);
    } finally {
      if (this.processingSession === session) this.processing = false;
      if (session === this.session) this.h.onInterim("");
    }
  }

  private async finish(blob: Blob, session: number, recorder: MediaRecorder, stream: MediaStream): Promise<void> {
    stream.getTracks().forEach(track => track.stop());
    if (this.recorder === recorder) {
      this.clearTimers(); this.recorder = null; this.releaseStream();
    }
    if (this.cancelled || session !== this.session) return;
    if (!blob.size) { this.processing = false; this.h.onError("No audio was recorded. Try again or type instead."); return; }
    this.processing = true; this.processingSession = session;
    this.h.onInterim("Transcribing on this device…");
    try {
      const out = await decodeAudioToPcm16k(blob);
      const bounded = out.length > 16_000 * 30 ? out.subarray(0, 16_000 * 30) : out;
      await this.transcribePcm(bounded, session);
    } catch (error) {
      const detail = error instanceof Error && error.message ? `: ${error.message}` : "";
      if (!this.cancelled && session === this.session) this.h.onError(`On-device audio decoding failed in this browser${detail}. Try again or type instead.`);
      if (this.processingSession === session) this.processing = false;
      if (session === this.session) this.h.onInterim("");
    }
  }
}
