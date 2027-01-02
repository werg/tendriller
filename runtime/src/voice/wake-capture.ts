// The foreground microphone session that both on-device wake captures run in: audio unlocked inside
// the person's gesture, one permission request at a time, and every resource given back by `stop()`.
import { mediaRequestSettled } from "../sensors";
import type { WakeState } from "./wakeword";

const SESSION_MS = 5 * 60_000;

export interface WakeCaptureHandlers {
  onState(state: WakeState, detail?: string): void;
  onCommand(text: string): void;
  isOutputSpeaking?(): boolean;
}

function audioConstructor(): typeof AudioContext | undefined {
  return window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
}

export function wakeErrorText(error: unknown): string {
  if (error instanceof DOMException && error.name === "NotAllowedError") return "Microphone access was denied. Check site permissions and tap Start again.";
  if (error instanceof DOMException && error.name === "NotFoundError") return "No microphone is available. Connect one or use typed input.";
  return error instanceof Error ? error.message : "On-device listening failed. You can type instead.";
}

export abstract class WakeCapture<Settings extends { workletUrl: string }, Handlers extends WakeCaptureHandlers> {
  protected readonly handlers: Handlers;
  protected settings: Settings | null = null;
  protected worklet: AudioWorkletNode | null = null;
  /** Worklet messages carry the sequence they were asked for with, so a stale one is recognized. */
  protected sequence = 0;
  private active = false;
  private initializing = false;
  private generation = 0;
  private context: AudioContext | null = null;
  private primed: AudioContext | null = null;
  private primedResume: Promise<void> | null = null;
  private primingError: unknown = null;
  private unlockTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionTimer: ReturnType<typeof setTimeout> | null = null;
  private rearmTimer: ReturnType<typeof setTimeout> | null = null;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private requestSettled: Promise<void> = Promise.resolve();
  private requesting = false;
  private deadlines = new Set<() => void>();
  private removeTrackListeners: Array<() => void> = [];

  constructor(handlers: Handlers) {
    this.handlers = handlers;
  }

  static supported(): boolean {
    return !!audioConstructor() && typeof AudioWorkletNode !== "undefined" && typeof Worker !== "undefined"
      && !!navigator.mediaDevices?.getUserMedia && typeof WebAssembly !== "undefined";
  }

  get running(): boolean { return this.active; }
  get preparing(): boolean { return this.initializing; }
  get microphoneActive(): boolean { return !!this.stream?.getAudioTracks().some(track => track.readyState === "live"); }
  /** Keep the origin microphone lease until a cancelled permission request actually settles. */
  get microphoneSettled(): Promise<void> { return this.requestSettled; }

  /** Get the model ready. Runs beside loading the worklet, before any microphone request. */
  protected abstract prepare(settings: Settings, current: () => boolean): Promise<void>;
  /** A message of the worklet for the current sequence. */
  protected abstract heard(message: Record<string, unknown>, current: () => boolean): void;
  /** Listen for the wake phrase: the microphone is open, or a command was dealt with. */
  protected abstract listen(): void;
  /** Give back what the subclass holds. Runs inside `stop()`. */
  protected abstract release(): void;

  /** Call synchronously from the person's Start gesture, before consent/preflight awaits. */
  unlock(): void {
    if (this.primed || this.context) return;
    this.primingError = null;
    try {
      const Constructor = audioConstructor();
      if (!Constructor) throw new Error("This browser has no microphone audio processing. You can type instead.");
      const context = this.primed = new Constructor({ latencyHint: "interactive" });
      this.primedResume = context.resume();
      // A permission/consent dialog cannot retain a silent audio device indefinitely.
      this.unlockTimer = setTimeout(() => {
        if (this.primed !== context) return;
        this.primed = null; this.primedResume = null;
        void context.close().catch(() => {});
      }, 30_000);
      void this.primedResume.catch(error => { this.primingError = error; });
    } catch (error) { this.primingError = error; }
  }

  /** `promise`, unless it takes longer than `milliseconds` or listening stops first. */
  protected async deadline<T>(promise: Promise<T>, milliseconds: number, message: string): Promise<T> {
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

  protected get outputSpeaking(): boolean {
    return Boolean(window.speechSynthesis?.speaking || this.handlers.isOutputSpeaking?.());
  }

  /** Listen again after a pause: no pre-wake audio, duplicate or speaker tail reaches another command. */
  protected rearm(milliseconds: number, current: () => boolean): void {
    this.rearmTimer = setTimeout(() => { this.rearmTimer = null; if (current()) this.listen(); }, milliseconds);
  }

  private visibility = () => {
    if (document.visibilityState !== "visible") this.stop("paused", "Microphone stopped because the page was hidden. Tap Start to listen again.");
  };
  private pagehide = () => this.stop("paused", "Microphone stopped when you left the page.");
  private interrupted = () => {
    if (this.active && this.context?.state !== "running") this.stop("paused", "Audio was interrupted by the browser or another app. Tap Start to listen again.");
  };

  /** Open the session. `refusal` is why these settings cannot run here, and `loading` is said meanwhile. */
  protected async open(settings: Settings, loading: string, refusal: string | null): Promise<boolean> {
    if (this.active) return false;
    if (this.requesting) {
      this.stop("error", "A previous microphone permission request is still pending. Dismiss it before starting again.");
      return false;
    }
    if (refusal) { this.stop("error", refusal); return false; }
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
    this.handlers.onState("loading", loading);
    try {
      if (!context || !resume || this.primingError) throw new Error("Tap Start again to allow audio processing in this browser.");
      await this.deadline(resume, 8_000, "Audio processing needs a fresh Start gesture in this browser.");
      if (!current()) return false;
      if (context.state !== "running" || !context.audioWorklet) throw new Error("AudioWorklet is unavailable or audio is blocked. Tap Start again or type.");
      context.addEventListener("statechange", this.interrupted);
      await Promise.all([
        this.prepare(settings, current),
        this.deadline(context.audioWorklet.addModule(settings.workletUrl), 30_000, "Microphone processing could not load."),
      ]);
      if (!current()) return false;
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
        const message = event.data;
        if (current() && message && message.sequence === this.sequence) this.heard(message, current);
      };
      worklet.onprocessorerror = () => { if (current()) this.stop("error", "Microphone processing failed. Tap Start to retry or type."); };
      this.source.connect(worklet); worklet.connect(context.destination);
      this.initializing = false;
      this.sessionTimer = setTimeout(() => this.stop("paused", "The five-minute listening limit was reached. Tap Start for another session."), SESSION_MS);
      this.listen();
      return true;
    } catch (error) {
      if (current()) this.stop("error", wakeErrorText(error));
      return false;
    } finally { if (generation === this.generation) this.initializing = false; }
  }

  stop(state: WakeState = "off", detail = "Microphone off."): void {
    this.active = false; this.initializing = false; ++this.generation;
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
    this.release();
    for (const cancel of this.deadlines) cancel();
    this.deadlines.clear();
    this.settings = null; ++this.sequence;
    this.handlers.onState(state, detail);
  }
}
