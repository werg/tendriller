import type { RuntimeArtifactFeatures } from "../../../contract/index.ts";
import { matchWakePhrase } from "./wakeword";
import { MAX_WAKE_SAMPLES, PCM_RATE } from "./pcm";
import { SPEECH_LANGUAGES, type ResolvedTinyAsrResources } from "./resources";
import type { SharedSpeechWorker } from "./shared-worker";
import type { SpeechContextBias } from "./types";
import { WakeCapture, wakeErrorText, type WakeCaptureHandlers } from "./wake-capture";

export interface LocalWakeSettings {
  phrase: string; lang: string; workletUrl: string;
  /** The model the worker loads: one of the two. */
  speech?: NonNullable<RuntimeArtifactFeatures["speech"]>;
  tinyAsr?: ResolvedTinyAsrResources;
  context?: SpeechContextBias;
  sharedWorker: SharedSpeechWorker;
}
export interface LocalWakeHandlers extends WakeCaptureHandlers {
  onWake(): void;
}
const LANGUAGES = new Set(SPEECH_LANGUAGES);
const INFERENCE_MS = 10_000;
const INFERENCE_BUDGET_MS = 20_000; // Wall time per fixed minute, a conservative CPU proxy.
const MAX_INFERENCES = 15;
const COMMAND_MS = 8_000;
const TOO_LONG = "On-device speech took too long. Listening stopped to limit device work.";

/** Bounded foreground phrase spotting using pinned local ASR, not a low-power KWS model. */
export class LocalWakeCapture extends WakeCapture<LocalWakeSettings, LocalWakeHandlers> {
  private retained: (() => void) | null = null;
  private inferenceAbort: AbortController | null = null;
  private busy = false;
  private commandUntil = 0;
  private commandTimer: ReturnType<typeof setTimeout> | null = null;
  private minuteStarted = 0;
  private inferenceMs = 0;
  private inferenceCount = 0;
  private audioSamples = 0;

  start(settings: LocalWakeSettings): Promise<boolean> {
    const language = settings.tinyAsr ? settings.tinyAsr.pack.language : (settings.lang.split("-")[0] ?? "").toLowerCase();
    const refusal = !settings.tinyAsr && !LANGUAGES.has(language)
      ? "On-device wake phrases support English, German, French, Spanish, Italian, Dutch and Polish. Choose a supported language or type."
      : !WakeCapture.supported() || !/[\p{L}\p{N}]/u.test(settings.phrase) || settings.phrase.length > 120
        ? "On-device wake input needs a microphone, AudioWorklet and a wake phrase of at most 120 characters."
        : null;
    return this.open({ ...settings, lang: language }, "Preparing the verified on-device speech model. Microphone is off.", refusal);
  }

  protected async prepare({ sharedWorker, speech, tinyAsr }: LocalWakeSettings, current: () => boolean): Promise<void> {
    this.retained = sharedWorker.retain();
    const abort = this.inferenceAbort = new AbortController();
    const options = {
      onProgress: (progress: string) => { if (current() && this.preparing) this.handlers.onState("loading", progress); },
      signal: abort.signal,
    };
    await this.deadline(
      tinyAsr ? sharedWorker.ensureInitTinyAsr(tinyAsr, options) : sharedWorker.ensureInit(speech!, options),
      180_000, TOO_LONG,
    );
    if (this.inferenceAbort === abort) this.inferenceAbort = null;
    this.minuteStarted = Date.now();
    this.inferenceMs = this.inferenceCount = this.audioSamples = 0;
  }

  protected heard(message: Record<string, unknown>, current: () => boolean): void {
    if (this.busy || message.type !== "utterance") return;
    const { samples } = message;
    if (!(samples instanceof ArrayBuffer) || !samples.byteLength || samples.byteLength > MAX_WAKE_SAMPLES * 4 || samples.byteLength % 4) {
      this.stop("error", "Microphone processing produced an invalid audio window."); return;
    }
    void this.process(new Float32Array(samples), current);
  }

  protected listen(): void {
    if (!this.worklet) return;
    this.busy = false;
    this.worklet.port.postMessage({ type: "listen", enabled: true, sequence: ++this.sequence });
    this.handlers.onState(this.commandUntil ? "command" : "listening", this.commandUntil
      ? "Wake phrase detected. Speak your command within eight seconds."
      : "Microphone on. Listening for your wake phrase on this device.");
  }

  private async process(pcm: Float32Array, current: () => boolean): Promise<void> {
    if (!this.settings) return;
    const { sharedWorker, lang, phrase, context } = this.settings;
    if (this.outputSpeaking) {
      pcm.fill(0);
      this.stop("paused", "Listening stopped while audio was speaking. Tap Start to listen again."); return;
    }
    const now = Date.now();
    if (now - this.minuteStarted >= 60_000) { this.minuteStarted = now; this.inferenceMs = 0; this.inferenceCount = 0; }
    this.audioSamples += pcm.length;
    if (++this.inferenceCount > MAX_INFERENCES || this.inferenceMs >= INFERENCE_BUDGET_MS || this.audioSamples > PCM_RATE * 120) {
      pcm.fill(0);
      this.stop("paused", "Listening stopped at the device work limit. Try a quieter place or use push-to-talk."); return;
    }
    this.busy = true;
    const commandWindow = this.commandUntil > now;
    // Stop the command timer while a window captured before its deadline is processed.
    this.clearCommand();
    this.handlers.onState("transcribing", commandWindow ? "Transcribing your command on this device…" : "Checking the wake phrase on this device…");
    if (!current()) { pcm.fill(0); return; }
    const abort = this.inferenceAbort = new AbortController();
    const timeoutMs = Math.min(INFERENCE_MS, INFERENCE_BUDGET_MS - this.inferenceMs);
    const options = { signal: abort.signal, timeoutMs, context };
    try {
      let command = "", woke = false;
      if (commandWindow) {
        const text = (await this.deadline(sharedWorker.transcribe(pcm, lang, options), timeoutMs, TOO_LONG)).trim();
        command = matchWakePhrase(text, phrase)?.command ?? text;
      } else {
        const result = await this.deadline(sharedWorker.detect(pcm, lang, phrase, options), timeoutMs, TOO_LONG);
        woke = result.matched;
        command = woke ? result.command.trim() : "";
      }
      this.inferenceMs += Date.now() - now;
      if (!current()) return;
      if (this.outputSpeaking) {
        this.stop("paused", "Listening stopped during audio playback. Tap Start to listen again."); return;
      }
      if (woke) {
        this.handlers.onState("detected", "Wake phrase detected.");
        if (!current()) return;
        this.handlers.onWake();
        if (!current()) return;
      }
      if (command) this.handlers.onCommand(command);
      if (!current()) return;
      if (command || commandWindow) {
        this.handlers.onState("listening", "Command captured. Wait for the wake phrase indicator before speaking again.");
        this.rearm(1_000, current);
        return;
      }
      if (woke) {
        this.commandUntil = Date.now() + COMMAND_MS;
        this.commandTimer = setTimeout(() => { this.clearCommand(); this.listen(); }, COMMAND_MS);
      }
      this.listen();
    } catch (error) { if (current()) this.stop("error", wakeErrorText(error)); }
    finally {
      pcm.fill(0);
      if (this.inferenceAbort === abort) this.inferenceAbort = null;
    }
  }

  private clearCommand(): void {
    if (this.commandTimer !== null) clearTimeout(this.commandTimer);
    this.commandTimer = null; this.commandUntil = 0;
  }

  protected release(): void {
    this.clearCommand();
    this.inferenceAbort?.abort(); this.inferenceAbort = null;
    this.retained?.(); this.retained = null;
    this.busy = false;
  }
}
