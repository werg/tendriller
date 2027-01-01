// Dedicated streaming acoustic wake-word detector backed by LiveKit WakeWord 2 (v2.2.0+, ONNX WASM)
// with seamless command capture via the tab's shared ASR worker (Telegram TinyASR default with
// built-in Silero VAD & neural end-of-turn detection, or Cactus Whistle fallback).
import type { WakeState } from "./wakeword";
import { matchWakePhrase } from "./wakeword";
import { BargeInDetector } from "./barge-in";
import { mediaRequestSettled } from "../sensors";
import type { ResolvedTinyAsrResources, ResolvedWakeWordResources } from "./resources";
import type { SharedSpeechWorker, SpeechStreamHandle } from "./shared-worker";
import type { RuntimeArtifactFeatures } from "../../../contract/index.ts";
import type { BargeInMode, SpeechContextBias, SpeechStreamPartial } from "./types";

export interface LiveKitWakeSettings {
  wakeword: ResolvedWakeWordResources;
  wakeWorkerUrl: string;
  workletUrl: string;
  lang: string;
  asrBackend: "tinyasr" | "whistle";
  sharedAsrWorker: SharedSpeechWorker;
  tinyAsrResources?: ResolvedTinyAsrResources;
  whistleResources?: NonNullable<RuntimeArtifactFeatures["speech"]>;
  context?: SpeechContextBias;
  thresholdOverride?: number;
}

export interface LiveKitWakeHandlers {
  onState(state: WakeState, detail?: string): void;
  onWake(detection?: { modelId: string; label: string; phrase: string; confidence: number; reason?: "wake" | "user_speech" }): void;
  onCommand(text: string): void;
  onPartial?(partial: SpeechStreamPartial): void;
  onLevel?(level: number): void;
  onDuck?(ducked: boolean): void;
  getBargeInMode?(): BargeInMode;
  getOutputLevel?(): number;
  isOutputSpeaking?(): boolean;
}

const SESSION_MS = 5 * 60_000;
const COMMAND_MAX_MS = 10_000;
const COMMAND_NO_SPEECH_MS = 6_000;
const COMMAND_SILENCE_MS = 1_500;
const STREAM_CHUNK_SAMPLES = 6_400; // 400 ms @ 16 kHz

function audioConstructor(): typeof AudioContext | undefined {
  return window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
}

function errorText(error: unknown): string {
  if (error instanceof DOMException && error.name === "NotAllowedError") return "Microphone access was denied. Check site permissions and tap Start again.";
  if (error instanceof DOMException && error.name === "NotFoundError") return "No microphone is available. Connect one or use typed input.";
  return error instanceof Error ? error.message : "On-device wake listening failed. You can type instead.";
}

export class LiveKitWakeCapture {
  private active = false;
  private initializing = false;
  private generation = 0;
  private context: AudioContext | null = null;
  private primed: AudioContext | null = null;
  private primedResume: Promise<void> | null = null;
  private primingError: unknown = null;
  private unlockTimer: ReturnType<typeof setTimeout> | null = null;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private worklet: AudioWorkletNode | null = null;
  private wakeWorker: Worker | null = null;
  private sharedAsr: SharedSpeechWorker | null = null;
  private sharedAsrRelease: (() => void) | null = null;
  private requestSettled: Promise<void> = Promise.resolve();
  private requesting = false;
  private pending = new Map<number, { resolve(value: Record<string, unknown>): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  private deadlines = new Set<() => void>();
  private nextId = 0;
  private sequence = 0;
  private frameInFlight = false;
  private phase: "kws" | "command" | "rearming" = "kws";
  private sessionTimer: ReturnType<typeof setTimeout> | null = null;
  private commandTimer: ReturnType<typeof setTimeout> | null = null;
  private silenceTimer: ReturnType<typeof setTimeout> | null = null;
  private rearmTimer: ReturnType<typeof setTimeout> | null = null;
  private settings: LiveKitWakeSettings | null = null;
  private removeTrackListeners: Array<() => void> = [];

  // Command capture state (active only after LiveKit WakeWord 2 fires)
  private commandHandle: SpeechStreamHandle | null = null;
  private commandPendingChunks: Float32Array[] = [];
  private commandPendingSamples = 0;
  private commandTotalSamples = 0;
  private commandFallbackChunks: Float32Array[] = [];
  private commandPushTail: Promise<void> = Promise.resolve();
  private commandSawSpeech = false;
  private commandLatestText = "";
  private commandFinishing = false;
  private asrAbort: AbortController | null = null;
  private readonly bargeIn = new BargeInDetector();
  private wasOutputSpeaking = false;

  private readonly handlers: LiveKitWakeHandlers;

  constructor(handlers: LiveKitWakeHandlers) {
    this.handlers = handlers;
  }

  static supported(): boolean {
    return !!audioConstructor() && typeof AudioWorkletNode !== "undefined" && typeof Worker !== "undefined"
      && !!navigator.mediaDevices?.getUserMedia && typeof WebAssembly !== "undefined";
  }

  get running(): boolean { return this.active; }
  get preparing(): boolean { return this.initializing; }
  get microphoneActive(): boolean { return !!this.stream?.getAudioTracks().some(track => track.readyState === "live"); }
  get microphoneSettled(): Promise<void> { return this.requestSettled; }

  /** Call synchronously inside the user's Start gesture before awaits. */
  unlock(): void {
    if (this.primed || this.context) return;
    this.primingError = null;
    try {
      const Constructor = audioConstructor();
      if (!Constructor) throw new Error("This browser has no microphone audio processing. You can type instead.");
      const ctx = this.primed = new Constructor({ latencyHint: "interactive" });
      this.primedResume = ctx.resume();
      this.unlockTimer = setTimeout(() => {
        if (this.primed !== ctx) return;
        this.primed = null; this.primedResume = null;
        void ctx.close().catch(() => {});
      }, 30_000);
      void this.primedResume.catch(error => { this.primingError = error; });
    } catch (error) { this.primingError = error; }
  }

  private async deadline<T>(promise: Promise<T>, milliseconds: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel: (() => void) | undefined;
    try {
      return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), milliseconds);
        cancel = () => reject(new Error("Listening stopped"));
        this.deadlines.add(cancel);
      })]);
    } finally { if (timer !== undefined) clearTimeout(timer); if (cancel) this.deadlines.delete(cancel); }
  }

  private callWake(action: string, data: Record<string, unknown>, timeout: number, transfer: Transferable[] = []): Promise<Record<string, unknown>> {
    const worker = this.wakeWorker;
    if (!worker) return Promise.reject(new Error("The wake-word worker is unavailable"));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const req = this.pending.get(id);
        if (!req) return;
        this.pending.delete(id);
        reject(new Error("On-device wake-word detector timed out. Listening stopped."));
        this.stop("error", "On-device wake-word detector timed out. Listening stopped.");
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { worker.postMessage({ id, action, ...data }, transfer); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(new Error(errorText(error))); }
    });
  }

  private visibility = () => {
    if (document.visibilityState !== "visible") this.stop("paused", "Microphone stopped because the page was hidden. Tap Start to listen again.");
  };
  private pagehide = () => this.stop("paused", "Microphone stopped when you left the page.");
  private interrupted = () => {
    if (this.active && this.context?.state !== "running") this.stop("paused", "Audio was interrupted by the browser or another app. Tap Start to listen again.");
  };

  async start(settings: LiveKitWakeSettings): Promise<boolean> {
    if (this.active) return false;
    if (this.requesting) {
      this.stop("error", "A previous microphone permission request is still pending. Dismiss it before starting again.");
      return false;
    }
    if (!LiveKitWakeCapture.supported()) {
      this.stop("error", "On-device wake word needs a microphone, AudioWorklet, WebAssembly and Web Workers.");
      return false;
    }
    if (document.visibilityState !== "visible") { this.stop("paused", "Keep this page visible to start listening."); return false; }
    this.unlock();
    const context = this.context = this.primed;
    const resume = this.primedResume;
    this.primed = null; this.primedResume = null;
    if (this.unlockTimer !== null) clearTimeout(this.unlockTimer);
    this.unlockTimer = null;
    this.active = true; this.initializing = true; this.settings = settings;
    const generation = ++this.generation;
    const current = () => this.active && generation === this.generation;
    document.addEventListener("visibilitychange", this.visibility);
    document.addEventListener("freeze", this.pagehide);
    window.addEventListener("pagehide", this.pagehide);
    const label = settings.wakeword.model.label;
    this.handlers.onState("loading", `Preparing LiveKit WakeWord 2 (“${label}”). Microphone is off.`);
    try {
      if (!context || !resume || this.primingError) throw new Error("Tap Start again to allow audio processing in this browser.");
      await this.deadline(resume, 8_000, "Audio processing needs a fresh Start gesture in this browser.");
      if (!current()) return false;
      if (context.state !== "running" || !context.audioWorklet) throw new Error("AudioWorklet is unavailable or audio is blocked. Tap Start again or type.");
      context.addEventListener("statechange", this.interrupted);

      const worker = this.wakeWorker = new Worker(settings.wakeWorkerUrl);
      worker.onmessage = event => {
        if (!current() || this.wakeWorker !== worker) return;
        const { id, progress, error, ...result } = event.data ?? {};
        if (progress) { if (this.initializing) this.handlers.onState("loading", String(progress)); return; }
        const pending = this.pending.get(id);
        if (!pending) return;
        clearTimeout(pending.timer); this.pending.delete(id);
        if (error) pending.reject(new Error(String(error))); else pending.resolve(result);
      };
      worker.onerror = () => { if (current()) this.stop("error", "The wake-word worker failed. Tap Start to retry or type."); };
      worker.onmessageerror = () => { if (current()) this.stop("error", "The wake-word worker returned an invalid response."); };

      const modelPayload = {
        ...settings.wakeword.model,
        ...(typeof settings.thresholdOverride === "number" ? { threshold: settings.thresholdOverride } : {}),
      };

      await Promise.all([
        this.callWake("init", { ort: settings.wakeword.ort, model: modelPayload }, 120_000),
        this.deadline(context.audioWorklet.addModule(settings.workletUrl), 30_000, "Microphone processing could not load."),
      ]);
      if (!current()) return false;

      // Retain the shared ASR worker and warm it in the background so command capture is instant once wake fires.
      this.sharedAsr = settings.sharedAsrWorker;
      this.sharedAsrRelease = settings.sharedAsrWorker.retain();
      const warmAc = new AbortController();
      this.asrAbort = warmAc;
      const warmPromise = settings.asrBackend === "tinyasr" && settings.tinyAsrResources
        ? settings.sharedAsrWorker.ensureInitTinyAsr(settings.tinyAsrResources, { signal: warmAc.signal })
        : settings.whistleResources
          ? settings.sharedAsrWorker.ensureInit(settings.whistleResources, { signal: warmAc.signal })
          : Promise.resolve();
      void warmPromise.catch(() => {}); // Errors surface when a command is actually captured.

      this.handlers.onState("starting", "Waiting for microphone permission…");
      if (!current()) return false;
      const request = navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
      this.requesting = true;
      const cleanup = request.then(stream => {
        if (!current()) stream.getTracks().forEach(track => track.stop());
      }, () => {});
      this.requestSettled = Promise.all([cleanup, mediaRequestSettled(request)]).then(() => {}).finally(() => { this.requesting = false; });
      const stream = await this.deadline(request, 30_000, "Microphone permission timed out. Dismiss the browser prompt and tap Start again.");
      if (!current()) { stream.getTracks().forEach(track => track.stop()); return false; }
      this.stream = stream;
      const tracks = stream.getAudioTracks();
      if (!tracks.length || tracks.some(track => track.readyState !== "live" || track.muted)) throw new Error("The microphone is unavailable or interrupted. Tap Start to retry.");
      for (const track of tracks) {
        const interrupted = () => this.stop("paused", "Microphone access ended or was interrupted. Tap Start to listen again.");
        track.addEventListener("ended", interrupted); track.addEventListener("mute", interrupted);
        this.removeTrackListeners.push(() => { track.removeEventListener("ended", interrupted); track.removeEventListener("mute", interrupted); });
      }
      this.source = context.createMediaStreamSource(stream);
      const worklet = this.worklet = new AudioWorkletNode(context, "tendriller-voice-pcm", {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: "explicit",
      });
      worklet.port.onmessage = event => {
        const msg = event.data;
        if (!current() || !msg || msg.sequence !== this.sequence) return;
        if (typeof msg.level === "number") {
          try { this.handlers.onLevel?.(msg.level); } catch { /* ignore */ }
        }
        if (this.phase === "kws" && msg.type === "kws-frame" && msg.samples instanceof ArrayBuffer) {
          this.handleKwsFrame(msg.samples, generation);
        } else if (this.phase === "command" && msg.type === "pcm" && msg.samples instanceof ArrayBuffer) {
          this.handleCommandPcm(new Float32Array(msg.samples), generation);
        }
      };
      worklet.onprocessorerror = () => { if (current()) this.stop("error", "Microphone processing failed. Tap Start to retry or type."); };
      this.source.connect(worklet); worklet.connect(context.destination);
      this.initializing = false;
      this.sessionTimer = setTimeout(() => this.stop("paused", "The five-minute listening limit was reached. Tap Start for another session."), SESSION_MS);
      this.enterKwsListening();
      return true;
    } catch (error) {
      if (current()) this.stop("error", errorText(error));
      return false;
    } finally { if (generation === this.generation) this.initializing = false; }
  }

  private enterKwsListening(): void {
    if (!this.active || !this.worklet || !this.settings) return;
    this.clearCommandTimers();
    this.phase = "kws";
    this.frameInFlight = false;
    this.worklet.port.postMessage({ type: "kws", enabled: true, sequence: ++this.sequence });
    this.handlers.onState("listening", `Microphone on. Say “${this.settings.wakeword.model.label}” on this device.`);
  }

  private handleKwsFrame(samples: ArrayBuffer, generation: number): void {
    if (!this.active || generation !== this.generation || this.phase !== "kws") return;
    const outputSpeaking = Boolean(window.speechSynthesis?.speaking || this.handlers.isOutputSpeaking?.());
    const bargeMode = this.handlers.getBargeInMode?.() ?? "off";
    if (outputSpeaking && bargeMode === "off") {
      new Float32Array(samples).fill(0);
      this.stop("paused", "Listening stopped while audio was speaking. Tap Start to listen again.");
      return;
    }
    // Reset barge-in detector whenever playback starts or finishes cleanly.
    if (outputSpeaking !== this.wasOutputSpeaking) {
      this.wasOutputSpeaking = outputSpeaking;
      this.bargeIn.reset(true);
      if (!outputSpeaking) this.handlers.onDuck?.(false);
    }
    // Two-stage speech barge-in during playback (when mode is "speech" or "auto").
    if (outputSpeaking && (bargeMode === "speech" || bargeMode === "auto")) {
      const floatView = new Float32Array(samples);
      const res = this.bargeIn.push(floatView, this.handlers.getOutputLevel?.() ?? 0);
      if (res.event === "duck") {
        this.handlers.onDuck?.(true);
      } else if (res.event === "unduck") {
        this.handlers.onDuck?.(false);
      } else if (res.event === "interrupt") {
        const preRoll = res.preRollPcm ?? this.bargeIn.snapshotCapturedPcm();
        this.bargeIn.reset(true);
        this.wasOutputSpeaking = false;
        this.handlers.onState("detected", "Interrupted — listening…");
        this.handlers.onWake({
          modelId: this.settings?.wakeword.model.id ?? "",
          label: this.settings?.wakeword.model.label ?? "",
          phrase: this.settings?.wakeword.model.phrase ?? "",
          confidence: 1,
          reason: "user_speech",
        });
        if (!this.active || generation !== this.generation) return;
        void this.beginCommandCapture(generation, preRoll);
        return;
      }
    }
    if (this.frameInFlight) {
      // Drop backpressured 80 ms frames instead of queuing unbounded latency.
      new Float32Array(samples).fill(0);
      return;
    }
    this.frameInFlight = true;
    void this.callWake("frame", { samples }, 5_000, [samples]).then(res => {
      this.frameInFlight = false;
      if (!this.active || generation !== this.generation || this.phase !== "kws") return;
      if (res.detected === true) {
        this.bargeIn.reset(true);
        this.wasOutputSpeaking = false;
        const detection = {
          modelId: String(res.modelId ?? this.settings?.wakeword.model.id ?? ""),
          label: String(res.label ?? this.settings?.wakeword.model.label ?? ""),
          phrase: String(res.phrase ?? this.settings?.wakeword.model.phrase ?? ""),
          confidence: typeof res.confidence === "number" ? res.confidence : Number(res.score ?? 1),
          reason: "wake" as const,
        };
        this.handlers.onState("detected", `“${detection.label}” detected.`);
        if (!this.active || generation !== this.generation) return;
        this.handlers.onWake(detection);
        if (!this.active || generation !== this.generation) return;
        void this.beginCommandCapture(generation);
      }
    }).catch(error => {
      this.frameInFlight = false;
      if (this.active && generation === this.generation) this.stop("error", errorText(error));
    });
  }

  private async beginCommandCapture(generation: number, seedPcm?: Float32Array): Promise<void> {
    if (!this.active || generation !== this.generation || !this.settings || !this.worklet || !this.sharedAsr) return;
    this.clearCommandTimers();
    this.phase = "command";
    this.commandFinishing = false;
    this.commandSawSpeech = Boolean(seedPcm?.length);
    this.commandLatestText = "";
    this.commandPendingChunks = seedPcm?.length ? [seedPcm] : [];
    this.commandPendingSamples = seedPcm?.length ?? 0;
    this.commandTotalSamples = seedPcm?.length ?? 0;
    this.commandFallbackChunks = seedPcm?.length ? [seedPcm] : [];
    this.commandPushTail = Promise.resolve();
    this.commandHandle = null;

    // Immediately switch the live AudioWorklet to capture mode so no words right after the wake phrase/barge-in are lost.
    this.worklet.port.postMessage({ type: "capture", enabled: true, sequence: ++this.sequence });
    this.handlers.onState("command", seedPcm?.length
      ? "Listening to your interruption…"
      : `“${this.settings.wakeword.model.label}” heard — speak your command now.`);

    this.commandTimer = setTimeout(() => {
      if (this.active && generation === this.generation && this.phase === "command") {
        void this.finishCommandCapture(generation);
      }
    }, COMMAND_MAX_MS);

    this.silenceTimer = setTimeout(() => {
      if (this.active && generation === this.generation && this.phase === "command" && !this.commandSawSpeech) {
        void this.finishCommandCapture(generation);
      }
    }, COMMAND_NO_SPEECH_MS);

    try {
      const ac = new AbortController();
      this.asrAbort = ac;
      if (this.settings.asrBackend === "tinyasr" && this.settings.tinyAsrResources) {
        await this.sharedAsr.ensureInitTinyAsr(this.settings.tinyAsrResources, {
          onProgress: p => { if (this.active && generation === this.generation) this.handlers.onState("command", p); },
          signal: ac.signal,
        });
      } else if (this.settings.whistleResources) {
        await this.sharedAsr.ensureInit(this.settings.whistleResources, {
          onProgress: p => { if (this.active && generation === this.generation) this.handlers.onState("command", p); },
          signal: ac.signal,
        });
      }
      if (!this.active || generation !== this.generation || this.phase !== "command") return;
      if (this.sharedAsr.supportsStreaming) {
        const handle = await this.sharedAsr.startStream(this.settings.lang, {
          signal: ac.signal,
          context: this.settings.context,
        });
        if (!this.active || generation !== this.generation || this.phase !== "command" || this.commandFinishing) {
          void handle.cancel();
          return;
        }
        this.commandHandle = handle;
        // Flush any PCM chunks buffered while ASR was starting up.
        if (this.commandPendingSamples > 0) this.flushCommandStream(generation);
      }
    } catch (error) {
      if (this.active && generation === this.generation) this.stop("error", errorText(error));
    }
  }

  private handleCommandPcm(chunk: Float32Array, generation: number): void {
    if (!this.active || generation !== this.generation || this.phase !== "command" || this.commandFinishing) return;
    if (window.speechSynthesis?.speaking || this.handlers.isOutputSpeaking?.()) {
      this.stop("paused", "Listening stopped while audio was speaking. Tap Start to listen again.");
      return;
    }
    const maxSamples = 16_000 * 10;
    const remaining = maxSamples - this.commandTotalSamples;
    if (remaining <= 0) {
      void this.finishCommandCapture(generation);
      return;
    }
    const take = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
    this.commandTotalSamples += take.length;

    // Simple energy speech detection to drive post-speech silence fallback when EOU does not trigger first.
    let energy = 0;
    for (let i = 0; i < take.length; i++) energy += take[i]! * take[i]!;
    const rms = Math.sqrt(energy / Math.max(1, take.length));
    if (rms >= 0.015) {
      this.commandSawSpeech = true;
      this.armPostSpeechSilenceTimer(generation);
    }

    if (this.commandHandle?.native) {
      this.commandPendingChunks.push(take);
      this.commandPendingSamples += take.length;
      if (this.commandPendingSamples >= STREAM_CHUNK_SAMPLES) {
        this.flushCommandStream(generation);
      }
    } else {
      this.commandFallbackChunks.push(take);
      if (!this.commandHandle) {
        // Also buffer into pending in case native streaming finishes opening moments later.
        this.commandPendingChunks.push(take);
        this.commandPendingSamples += take.length;
      }
    }
  }

  private armPostSpeechSilenceTimer(generation: number): void {
    if (this.silenceTimer !== null) clearTimeout(this.silenceTimer);
    this.silenceTimer = setTimeout(() => {
      if (this.active && generation === this.generation && this.phase === "command" && !this.commandFinishing) {
        void this.finishCommandCapture(generation);
      }
    }, COMMAND_SILENCE_MS);
  }

  private flushCommandStream(generation: number): void {
    const handle = this.commandHandle;
    if (!handle || !this.commandPendingSamples) return;
    const chunks = this.commandPendingChunks;
    const total = this.commandPendingSamples;
    this.commandPendingChunks = [];
    this.commandPendingSamples = 0;
    const merged = new Float32Array(total);
    let offset = 0;
    for (const c of chunks) { merged.set(c, offset); offset += c.length; }
    this.commandPushTail = this.commandPushTail.then(async () => {
      if (!this.active || generation !== this.generation || this.phase !== "command" || this.commandHandle !== handle) return;
      try {
        const partial = await handle.push(merged);
        if (!this.active || generation !== this.generation || this.phase !== "command") return;
        if (partial.text) {
          this.commandSawSpeech = true;
          this.commandLatestText = partial.text;
          this.handlers.onPartial?.(partial);
          this.armPostSpeechSilenceTimer(generation);
        }
        // TinyASR's neural end-of-turn head (eou_head): finish immediately when the speaker completes their sentence.
        if (this.commandSawSpeech && this.commandLatestText && typeof partial.eouProbability === "number" && partial.eouProbability > 0.5) {
          void this.finishCommandCapture(generation);
        }
      } catch { /* Non-fatal chunk error; finishCommandCapture handles finalization. */ }
    });
  }

  private async finishCommandCapture(generation: number): Promise<void> {
    if (this.commandFinishing || !this.active || generation !== this.generation || !this.settings) return;
    this.commandFinishing = true;
    this.clearCommandTimers();
    this.handlers.onState("transcribing", "Transcribing your command on this device…");
    try {
      const handle = this.commandHandle;
      let text = "";
      if (handle?.native) {
        this.flushCommandStream(generation);
        // The queued pushes check `commandHandle`, so it stays set until the last chunk is in.
        await this.commandPushTail;
        if (!this.active || generation !== this.generation) { void handle.cancel(); return; }
        this.commandHandle = null;
        text = (await handle.stop()).trim();
      } else if (this.commandFallbackChunks.length > 0 && this.sharedAsr) {
        const total = this.commandFallbackChunks.reduce((s, c) => s + c.length, 0);
        const merged = new Float32Array(total);
        let offset = 0;
        for (const c of this.commandFallbackChunks) { merged.set(c, offset); offset += c.length; }
        this.commandFallbackChunks = [];
        text = (await this.sharedAsr.transcribe(merged, this.settings.lang, {
          timeoutMs: 12_000,
          context: this.settings.context,
        })).trim();
      }
      if (!this.active || generation !== this.generation) return;
      if (window.speechSynthesis?.speaking || this.handlers.isOutputSpeaking?.()) {
        this.stop("paused", "Listening stopped during audio playback. Tap Start to listen again.");
        return;
      }
      if (text) {
        // Strip leading wake phrase if the speaker repeated it at the start of the command window.
        const match = matchWakePhrase(text, this.settings.wakeword.model.phrase);
        const command = (match ? match.command : text).trim();
        if (command) this.handlers.onCommand(command);
      }
      this.rearm(generation);
    } catch (error) {
      if (this.active && generation === this.generation) this.stop("error", errorText(error));
    }
  }

  private rearm(generation: number): void {
    this.clearCommandTimers();
    if (!this.active || generation !== this.generation) return;
    this.phase = "rearming";
    this.commandFinishing = false;
    void this.callWake("reset", {}, 5_000).catch(() => {});
    this.handlers.onState("listening", `Command captured. Listening for “${this.settings?.wakeword.model.label ?? "wake word"}”…`);
    this.rearmTimer = setTimeout(() => {
      this.rearmTimer = null;
      if (this.active && generation === this.generation) this.enterKwsListening();
    }, 900);
  }

  private clearCommandTimers(): void {
    if (this.commandTimer !== null) clearTimeout(this.commandTimer);
    if (this.silenceTimer !== null) clearTimeout(this.silenceTimer);
    this.commandTimer = null;
    this.silenceTimer = null;
  }

  stop(state: WakeState = "off", detail = "Microphone off."): void {
    this.active = false; this.initializing = false; ++this.generation;
    this.clearCommandTimers();
    for (const timer of [this.sessionTimer, this.rearmTimer, this.unlockTimer]) if (timer !== null) clearTimeout(timer);
    this.sessionTimer = this.rearmTimer = this.unlockTimer = null;
    document.removeEventListener("visibilitychange", this.visibility);
    document.removeEventListener("freeze", this.pagehide);
    window.removeEventListener("pagehide", this.pagehide);
    for (const remove of this.removeTrackListeners.splice(0)) remove();
    this.stream?.getTracks().forEach(track => track.stop()); this.stream = null;
    try { this.worklet?.port.postMessage({ type: "close" }); this.worklet?.port.close(); this.worklet?.disconnect(); this.source?.disconnect(); } catch { /* Already disconnected. */ }
    this.worklet = null; this.source = null;
    this.context?.removeEventListener("statechange", this.interrupted);
    if (this.context) void this.context.close().catch(() => {});
    if (this.primed) void this.primed.close().catch(() => {});
    this.context = this.primed = null; this.primedResume = null;
    if (this.commandHandle) { void this.commandHandle.cancel(); this.commandHandle = null; }
    this.commandPendingChunks = []; this.commandPendingSamples = 0; this.commandFallbackChunks = [];
    this.asrAbort?.abort(); this.asrAbort = null;
    this.sharedAsrRelease?.(); this.sharedAsrRelease = null; this.sharedAsr = null;
    this.wakeWorker?.terminate(); this.wakeWorker = null;
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(new Error("Listening stopped")); }
    for (const cancel of this.deadlines) cancel();
    this.deadlines.clear();
    this.pending.clear();
    this.settings = null; this.frameInFlight = false; this.commandFinishing = false; ++this.sequence;
    this.handlers.onState(state, detail);
  }
}
