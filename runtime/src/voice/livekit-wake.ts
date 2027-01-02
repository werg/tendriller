// Dedicated streaming acoustic wake-word detector backed by LiveKit WakeWord 2 (v2.2.0+, ONNX WASM)
// with seamless command capture via the tab's shared ASR worker (Telegram TinyASR default with
// built-in Silero VAD & neural end-of-turn detection, or Cactus Whistle fallback).
import { matchWakePhrase } from "./wakeword";
import { BargeInDetector } from "./barge-in";
import type { ResolvedTinyAsrResources, ResolvedWakeWordResources } from "./resources";
import type { SharedSpeechWorker, SpeechStreamHandle } from "./shared-worker";
import type { RuntimeArtifactFeatures } from "../../../contract/index.ts";
import type { BargeInMode, SpeechContextBias, SpeechStreamPartial } from "./types";
import { WakeCapture, wakeErrorText, type WakeCaptureHandlers } from "./wake-capture";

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

export interface LiveKitWakeHandlers extends WakeCaptureHandlers {
  onWake(detection?: { modelId: string; label: string; phrase: string; confidence: number; reason?: "wake" | "user_speech" }): void;
  onPartial?(partial: SpeechStreamPartial): void;
  onLevel?(level: number): void;
  onDuck?(ducked: boolean): void;
  getBargeInMode?(): BargeInMode;
  getOutputLevel?(): number;
}

const COMMAND_MAX_MS = 10_000;
const COMMAND_NO_SPEECH_MS = 6_000;
const COMMAND_SILENCE_MS = 1_500;
const STREAM_CHUNK_SAMPLES = 6_400; // 400 ms @ 16 kHz

export class LiveKitWakeCapture extends WakeCapture<LiveKitWakeSettings, LiveKitWakeHandlers> {
  private wakeWorker: Worker | null = null;
  private sharedAsrRelease: (() => void) | null = null;
  private pending = new Map<number, { resolve(value: Record<string, unknown>): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  private nextId = 0;
  private frameInFlight = false;
  private phase: "kws" | "command" | "rearming" = "kws";
  private commandTimer: ReturnType<typeof setTimeout> | null = null;
  private silenceTimer: ReturnType<typeof setTimeout> | null = null;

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

  start(settings: LiveKitWakeSettings): Promise<boolean> {
    return this.open(settings, `Preparing LiveKit WakeWord 2 (“${settings.wakeword.model.label}”). Microphone is off.`,
      WakeCapture.supported() ? null : "On-device wake word needs a microphone, AudioWorklet, WebAssembly and Web Workers.");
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
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(new Error(wakeErrorText(error))); }
    });
  }

  protected async prepare(settings: LiveKitWakeSettings, current: () => boolean): Promise<void> {
    const worker = this.wakeWorker = new Worker(settings.wakeWorkerUrl);
    worker.onmessage = event => {
      if (!current() || this.wakeWorker !== worker) return;
      const { id, progress, error, ...result } = event.data ?? {};
      if (progress) { if (this.preparing) this.handlers.onState("loading", String(progress)); return; }
      const pending = this.pending.get(id);
      if (!pending) return;
      clearTimeout(pending.timer); this.pending.delete(id);
      if (error) pending.reject(new Error(String(error))); else pending.resolve(result);
    };
    worker.onerror = () => { if (current()) this.stop("error", "The wake-word worker failed. Tap Start to retry or type."); };
    worker.onmessageerror = () => { if (current()) this.stop("error", "The wake-word worker returned an invalid response."); };
    await this.callWake("init", {
      ort: settings.wakeword.ort,
      model: {
        ...settings.wakeword.model,
        ...(typeof settings.thresholdOverride === "number" ? { threshold: settings.thresholdOverride } : {}),
      },
    }, 120_000);
    if (!current()) return;
    // Retain the shared ASR worker and warm it in the background so command capture is instant once wake fires.
    this.sharedAsrRelease = settings.sharedAsrWorker.retain();
    this.asrAbort = new AbortController();
    void this.loadAsr(settings, this.asrAbort.signal).catch(() => {}); // Errors surface when a command is actually captured.
  }

  private async loadAsr(settings: LiveKitWakeSettings, signal: AbortSignal, onProgress?: (text: string) => void): Promise<void> {
    if (settings.asrBackend === "tinyasr" && settings.tinyAsrResources) await settings.sharedAsrWorker.ensureInitTinyAsr(settings.tinyAsrResources, { signal, onProgress });
    else if (settings.whistleResources) await settings.sharedAsrWorker.ensureInit(settings.whistleResources, { signal, onProgress });
  }

  protected heard(message: Record<string, unknown>, current: () => boolean): void {
    if (typeof message.level === "number") {
      try { this.handlers.onLevel?.(message.level); } catch { /* ignore */ }
    }
    if (!current() || !(message.samples instanceof ArrayBuffer)) return;
    if (this.phase === "kws" && message.type === "kws-frame") this.handleKwsFrame(message.samples, current);
    else if (this.phase === "command" && message.type === "pcm") this.handleCommandPcm(new Float32Array(message.samples), current);
  }

  protected listen(): void {
    if (!this.worklet || !this.settings) return;
    this.clearCommandTimers();
    this.phase = "kws";
    this.frameInFlight = false;
    this.worklet.port.postMessage({ type: "kws", enabled: true, sequence: ++this.sequence });
    this.handlers.onState("listening", `Microphone on. Say “${this.settings.wakeword.model.label}” on this device.`);
  }

  private handleKwsFrame(samples: ArrayBuffer, current: () => boolean): void {
    if (!current() || this.phase !== "kws") return;
    const outputSpeaking = this.outputSpeaking;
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
        if (!current()) return;
        void this.beginCommandCapture(current, preRoll);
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
      if (!current() || this.phase !== "kws") return;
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
        if (!current()) return;
        this.handlers.onWake(detection);
        if (!current()) return;
        void this.beginCommandCapture(current);
      }
    }).catch(error => {
      this.frameInFlight = false;
      if (current()) this.stop("error", wakeErrorText(error));
    });
  }

  private async beginCommandCapture(current: () => boolean, seedPcm?: Float32Array): Promise<void> {
    const settings = this.settings;
    if (!current() || !settings || !this.worklet) return;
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
      : `“${settings.wakeword.model.label}” heard — speak your command now.`);

    this.commandTimer = setTimeout(() => {
      if (current() && this.phase === "command") {
        void this.finishCommandCapture(current);
      }
    }, COMMAND_MAX_MS);

    this.silenceTimer = setTimeout(() => {
      if (current() && this.phase === "command" && !this.commandSawSpeech) {
        void this.finishCommandCapture(current);
      }
    }, COMMAND_NO_SPEECH_MS);

    try {
      const ac = new AbortController();
      this.asrAbort = ac;
      await this.loadAsr(settings, ac.signal, progress => { if (current()) this.handlers.onState("command", progress); });
      if (!current() || this.phase !== "command") return;
      if (settings.sharedAsrWorker.supportsStreaming) {
        const handle = await settings.sharedAsrWorker.startStream(settings.lang, {
          signal: ac.signal,
          context: settings.context,
        });
        if (!current() || this.phase !== "command" || this.commandFinishing) {
          void handle.cancel();
          return;
        }
        this.commandHandle = handle;
        // Flush any PCM chunks buffered while ASR was starting up.
        if (this.commandPendingSamples > 0) this.flushCommandStream(current);
      }
    } catch (error) {
      if (current()) this.stop("error", wakeErrorText(error));
    }
  }

  private handleCommandPcm(chunk: Float32Array, current: () => boolean): void {
    if (!current() || this.phase !== "command" || this.commandFinishing) return;
    if (this.outputSpeaking) {
      this.stop("paused", "Listening stopped while audio was speaking. Tap Start to listen again.");
      return;
    }
    const maxSamples = 16_000 * 10;
    const remaining = maxSamples - this.commandTotalSamples;
    if (remaining <= 0) {
      void this.finishCommandCapture(current);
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
      this.armPostSpeechSilenceTimer(current);
    }

    if (this.commandHandle?.native) {
      this.commandPendingChunks.push(take);
      this.commandPendingSamples += take.length;
      if (this.commandPendingSamples >= STREAM_CHUNK_SAMPLES) {
        this.flushCommandStream(current);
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

  private armPostSpeechSilenceTimer(current: () => boolean): void {
    if (this.silenceTimer !== null) clearTimeout(this.silenceTimer);
    this.silenceTimer = setTimeout(() => {
      if (current() && this.phase === "command" && !this.commandFinishing) {
        void this.finishCommandCapture(current);
      }
    }, COMMAND_SILENCE_MS);
  }

  private flushCommandStream(current: () => boolean): void {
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
      if (!current() || this.phase !== "command" || this.commandHandle !== handle) return;
      try {
        const partial = await handle.push(merged);
        if (!current() || this.phase !== "command") return;
        if (partial.text) {
          this.commandSawSpeech = true;
          this.commandLatestText = partial.text;
          this.handlers.onPartial?.(partial);
          this.armPostSpeechSilenceTimer(current);
        }
        // TinyASR's neural end-of-turn head (eou_head): finish immediately when the speaker completes their sentence.
        if (this.commandSawSpeech && this.commandLatestText && typeof partial.eouProbability === "number" && partial.eouProbability > 0.5) {
          void this.finishCommandCapture(current);
        }
      } catch { /* Non-fatal chunk error; finishCommandCapture handles finalization. */ }
    });
  }

  private async finishCommandCapture(current: () => boolean): Promise<void> {
    if (this.commandFinishing || !current() || !this.settings) return;
    this.commandFinishing = true;
    this.clearCommandTimers();
    this.handlers.onState("transcribing", "Transcribing your command on this device…");
    try {
      const handle = this.commandHandle;
      let text = "";
      if (handle?.native) {
        this.flushCommandStream(current);
        // The queued pushes check `commandHandle`, so it stays set until the last chunk is in.
        await this.commandPushTail;
        if (!current()) { void handle.cancel(); return; }
        this.commandHandle = null;
        text = (await handle.stop()).trim();
      } else if (this.commandFallbackChunks.length > 0) {
        const total = this.commandFallbackChunks.reduce((s, c) => s + c.length, 0);
        const merged = new Float32Array(total);
        let offset = 0;
        for (const c of this.commandFallbackChunks) { merged.set(c, offset); offset += c.length; }
        this.commandFallbackChunks = [];
        text = (await this.settings.sharedAsrWorker.transcribe(merged, this.settings.lang, {
          timeoutMs: 12_000,
          context: this.settings.context,
        })).trim();
      }
      if (!current()) return;
      if (this.outputSpeaking) {
        this.stop("paused", "Listening stopped during audio playback. Tap Start to listen again.");
        return;
      }
      if (text) {
        // Strip leading wake phrase if the speaker repeated it at the start of the command window.
        const match = matchWakePhrase(text, this.settings.wakeword.model.phrase);
        const command = (match ? match.command : text).trim();
        if (command) this.handlers.onCommand(command);
      }
      this.awaitNextWake(current);
    } catch (error) {
      if (current()) this.stop("error", wakeErrorText(error));
    }
  }

  private awaitNextWake(current: () => boolean): void {
    this.clearCommandTimers();
    if (!current()) return;
    this.phase = "rearming";
    this.commandFinishing = false;
    void this.callWake("reset", {}, 5_000).catch(() => {});
    this.handlers.onState("listening", `Command captured. Listening for “${this.settings?.wakeword.model.label ?? "wake word"}”…`);
    this.rearm(900, current);
  }

  private clearCommandTimers(): void {
    if (this.commandTimer !== null) clearTimeout(this.commandTimer);
    if (this.silenceTimer !== null) clearTimeout(this.silenceTimer);
    this.commandTimer = null;
    this.silenceTimer = null;
  }

  protected release(): void {
    this.clearCommandTimers();
    if (this.commandHandle) { void this.commandHandle.cancel(); this.commandHandle = null; }
    this.commandPendingChunks = []; this.commandPendingSamples = 0; this.commandFallbackChunks = [];
    this.asrAbort?.abort(); this.asrAbort = null;
    this.sharedAsrRelease?.(); this.sharedAsrRelease = null;
    this.wakeWorker?.terminate(); this.wakeWorker = null;
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(new Error("Listening stopped")); }
    this.pending.clear();
    this.frameInFlight = false; this.commandFinishing = false;
  }
}
