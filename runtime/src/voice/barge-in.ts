// Sensible speech-driven barge-in (interruption) for spoken assistant output.
//
// Two-stage interruption avoids cutting off replies on brief coughs, keyboard clicks,
// or residual speaker echo, while keeping interruptions fast and natural:
//   1. idle -> suspect (~100 ms sustained voiceband energy above adaptive noise + echo floor):
//      Soft-ducks TTS volume (1.0 -> 0.22) and retains a 480 ms pre-roll PCM ring buffer so the
//      user's opening syllable is never clipped.
//   2. suspect -> idle (false alarm): if energy drops within ~220 ms or ASR shows self-echo,
//      smoothly restores TTS volume to 1.0 and keeps speaking.
//   3. suspect -> confirmed (~320 ms sustained voice, or wake phrase, or confirmed non-echo words):
//      Hard-interrupts TTS + active chat stream and hands pre-roll + onset PCM directly into
//      speech capture (or stops silently if the user only said a stop command like "stop"/"wait").

import type { MicrophoneSession } from "./microphone.ts";
import { PCM_FRAME, PCM_RATE } from "./pcm.ts";

export type BargeInStage = "idle" | "suspect" | "confirmed";

export interface BargeInDetectorOptions {
  /** Minimum RMS energy for speech onset (default 0.022). */
  minSpeechRms?: number;
  /** Multiplier above adaptive ambient noise floor (default 3.2). */
  noiseMultiplier?: number;
  /** Multiplier against live TTS playback RMS to reject residual speaker bleed (default 0.30). */
  echoRejectionRatio?: number;
  /** Consecutive voiced duration (ms) to enter soft-duck suspect state (default 100 ms = 5 frames). */
  onsetMs?: number;
  /** Sustained voiced duration (ms) to confirm hard interrupt (default 320 ms = 16 frames). */
  confirmMs?: number;
  /** Silence duration (ms) while suspect before recovering back to idle (default 220 ms = 11 frames). */
  recoverSilenceMs?: number;
  /** Pre-roll audio retained before speech onset (default 480 ms). */
  preRollMs?: number;
  /** Grace window (ms) after playback starts before allowing energy-only barge-in (default 180 ms). */
  startupGraceMs?: number;
}

export interface BargeInFrameResult {
  readonly stage: BargeInStage;
  readonly event: "none" | "duck" | "unduck" | "interrupt";
  /** Captured pre-roll + onset 16 kHz PCM samples when `event === "interrupt"`. */
  readonly preRollPcm?: Float32Array;
  readonly rms: number;
}

const STOP_ONLY_PHRASES = new Set([
  "stop",
  "stop speaking",
  "stop talking",
  "be quiet",
  "quiet",
  "silence",
  "hush",
  "shut up",
  "pause",
  "cancel",
  "never mind",
  "nevermind",
  "hold on",
  "wait",
  "wait a second",
  "enough",
  "okay stop",
  "ok stop",
  "please stop",
  "that's enough",
  "thats enough",
]);

const EXPLICIT_INTERRUPT_WORDS = new Set([
  "stop",
  "wait",
  "hold",
  "pause",
  "cancel",
  "quiet",
  "hush",
  "actually",
  "excuse",
  "nevermind",
  "no",
]);

function normalizeWords(text: string): string[] {
  return String(text ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

/**
 * True when the user's interrupting utterance is strictly a stop/silence command
 * (e.g. "stop", "hold on", "never mind") that should silence output without being
 * forwarded to the agent as a new chat prompt.
 */
export function isStopOnlyCommand(text: string): boolean {
  const normalized = normalizeWords(text).join(" ");
  if (!normalized) return false;
  return STOP_ONLY_PHRASES.has(normalized);
}

/**
 * Guard against residual speaker-to-mic bleed triggering false barge-in or fake user messages.
 * Returns true when `heard` looks overwhelmingly like a verbatim echo of `recentSpoken`.
 */
export function isLikelySelfEcho(heard: string, recentSpoken: string): boolean {
  const heardWords = normalizeWords(heard);
  if (heardWords.length === 0) return false;
  const spokenWords = normalizeWords(recentSpoken);
  if (spokenWords.length === 0) return false;

  // Never suppress explicit user stop/interrupt commands unless the exact phrase was just echoed verbatim in a long tail.
  if (heardWords.length <= 2 && heardWords.every(w => EXPLICIT_INTERRUPT_WORDS.has(w))) {
    const exactPhrase = heardWords.join(" ");
    const spokenJoined = spokenWords.join(" ");
    if (!spokenJoined.includes(exactPhrase)) return false;
    // Even if the assistant happened to say "stop", a single-word "stop" from the user should interrupt.
    if (heardWords.length === 1 && heardWords[0] === "stop") return false;
  }

  // Exact substring match of >= 2 words inside recent spoken output is almost certainly speaker echo.
  const heardJoined = heardWords.join(" ");
  const spokenJoined = spokenWords.join(" ");
  if (heardWords.length >= 2 && spokenJoined.includes(heardJoined)) {
    return true;
  }

  // High token overlap (>= 70% of heard words appear in recent spoken window) for >= 3 words.
  if (heardWords.length >= 3) {
    const spokenSet = new Set(spokenWords);
    let hits = 0;
    for (const w of heardWords) {
      if (spokenSet.has(w)) hits++;
    }
    if (hits / heardWords.length >= 0.7) return true;
  }

  return false;
}

/** Compute RMS and normalized zero-crossing rate on a 20 ms frame (320 samples @ 16 kHz). */
function frameStats(frame: Float32Array): { rms: number; zcr: number } {
  let power = 0;
  let crossings = 0;
  let prev = frame[0] ?? 0;
  for (let i = 0; i < frame.length; i++) {
    const sample = frame[i]!;
    power += sample * sample;
    if (i > 0 && ((sample >= 0 && prev < 0) || (sample < 0 && prev >= 0))) crossings++;
    prev = sample;
  }
  return {
    rms: Math.sqrt(power / Math.max(1, frame.length)),
    zcr: crossings / Math.max(1, frame.length - 1),
  };
}

/**
 * Pure, deterministic two-stage acoustic barge-in detector over 16 kHz mono PCM.
 * Runs on 20 ms frames (320 samples) with zero allocations on steady-state frames.
 */
export class BargeInDetector {
  private readonly minSpeechRms: number;
  private readonly noiseMultiplier: number;
  private readonly echoRejectionRatio: number;
  private readonly onsetFrames: number;
  private readonly confirmFrames: number;
  private readonly recoverSilenceFrames: number;
  private readonly startupGraceFrames: number;

  private readonly preRoll: Float32Array;
  private preRollPos = 0;
  private preRollFilled = 0;

  private readonly frame = new Float32Array(PCM_FRAME);
  private frameLen = 0;

  private suspectChunks: Float32Array[] = [];
  private suspectSamples = 0;
  private readonly maxSuspectSamples = PCM_RATE * 2;

  private stage: BargeInStage = "idle";
  private noiseFloor = 0.004;
  private voicedStreak = 0;
  private totalVoicedInSuspect = 0;
  private quietInSuspect = 0;
  private framesSinceStart = 0;

  constructor(options: BargeInDetectorOptions = {}) {
    this.minSpeechRms = options.minSpeechRms ?? 0.022;
    this.noiseMultiplier = options.noiseMultiplier ?? 3.2;
    this.echoRejectionRatio = options.echoRejectionRatio ?? 0.30;
    this.onsetFrames = Math.max(2, Math.round((options.onsetMs ?? 100) / 20));
    this.confirmFrames = Math.max(this.onsetFrames + 2, Math.round((options.confirmMs ?? 320) / 20));
    this.recoverSilenceFrames = Math.max(3, Math.round((options.recoverSilenceMs ?? 220) / 20));
    this.startupGraceFrames = Math.max(0, Math.round((options.startupGraceMs ?? 180) / 20));
    const preRollSamples = Math.max(PCM_FRAME * 4, Math.round(((options.preRollMs ?? 480) / 1000) * PCM_RATE));
    this.preRoll = new Float32Array(preRollSamples);
  }

  get currentStage(): BargeInStage { return this.stage; }

  /** Reset state between spoken turns (optionally preserving learned noise floor). */
  reset(preserveNoiseFloor = true): void {
    this.stage = "idle";
    this.frameLen = 0;
    this.preRollPos = 0;
    this.preRollFilled = 0;
    this.preRoll.fill(0);
    this.suspectChunks = [];
    this.suspectSamples = 0;
    this.voicedStreak = 0;
    this.totalVoicedInSuspect = 0;
    this.quietInSuspect = 0;
    this.framesSinceStart = 0;
    if (!preserveNoiseFloor) this.noiseFloor = 0.004;
  }

  /** Export the accumulated pre-roll + onset PCM (used when wake-word or ASR confirms early). */
  snapshotCapturedPcm(): Float32Array {
    const total = this.preRollFilled + this.suspectSamples;
    const out = new Float32Array(total);
    let offset = 0;
    if (this.preRollFilled > 0) {
      const start = (this.preRollPos - this.preRollFilled + this.preRoll.length) % this.preRoll.length;
      const firstLen = Math.min(this.preRollFilled, this.preRoll.length - start);
      out.set(this.preRoll.subarray(start, start + firstLen), 0);
      offset += firstLen;
      if (firstLen < this.preRollFilled) {
        out.set(this.preRoll.subarray(0, this.preRollFilled - firstLen), offset);
        offset += this.preRollFilled - firstLen;
      }
    }
    for (const chunk of this.suspectChunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }

  /**
   * Push 16 kHz mono PCM samples from the AEC microphone stream.
   * `outputLevel` is the current normalized (0..1) playback RMS of the assistant's speech.
   */
  push(samples: Float32Array, outputLevel = 0): BargeInFrameResult {
    if (this.stage === "confirmed") {
      return { stage: "confirmed", event: "none", rms: 0 };
    }
    let event: BargeInFrameResult["event"] = "none";
    let lastRms = 0;
    let preRollPcm: Float32Array | undefined;

    for (let i = 0; i < samples.length; i++) {
      const raw = samples[i]!;
      const clamped = Number.isFinite(raw) ? (raw > 1 ? 1 : raw < -1 ? -1 : raw) : 0;
      this.frame[this.frameLen++] = clamped;
      if (this.frameLen < PCM_FRAME) continue;
      this.frameLen = 0;
      this.framesSinceStart++;

      const { rms, zcr } = frameStats(this.frame);
      lastRms = rms;

      // Reject pure high-frequency hiss / sharp clicks outside typical speech zero-crossing band.
      // Human voiced speech sits roughly in ZCR 0.015..0.38; unvoiced fricatives can reach ~0.48.
      const speechLikeBand = zcr >= 0.01 && zcr <= 0.45;
      const echoFloor = Math.max(0, Math.min(1, outputLevel)) * this.echoRejectionRatio;
      const threshold = Math.max(this.minSpeechRms, this.noiseFloor * this.noiseMultiplier, echoFloor);
      const inGrace = this.framesSinceStart <= this.startupGraceFrames;
      const voiced = !inGrace && speechLikeBand && rms >= threshold;

      if (this.stage === "idle") {
        // Keep updating ambient noise floor during non-voiced frames when output is quiet.
        if (!voiced && outputLevel < 0.05) {
          this.noiseFloor = this.noiseFloor * 0.96 + Math.min(rms, 0.025) * 0.04;
        }
        if (voiced) {
          this.voicedStreak++;
          this.appendSuspectFrame(this.frame);
          if (this.voicedStreak >= this.onsetFrames) {
            this.stage = "suspect";
            this.totalVoicedInSuspect = this.voicedStreak;
            this.quietInSuspect = 0;
            event = "duck";
          }
        } else {
          // Not yet suspect: fold any brief 1-4 frame blip back into pre-roll ring and reset streak.
          if (this.suspectChunks.length > 0) {
            for (const c of this.suspectChunks) this.writePreRoll(c);
            this.suspectChunks = [];
            this.suspectSamples = 0;
          }
          this.voicedStreak = 0;
          this.writePreRoll(this.frame);
        }
      } else if (this.stage === "suspect") {
        this.appendSuspectFrame(this.frame);
        if (voiced) {
          this.totalVoicedInSuspect++;
          this.quietInSuspect = 0;
          if (this.totalVoicedInSuspect >= this.confirmFrames) {
            this.stage = "confirmed";
            preRollPcm = this.snapshotCapturedPcm();
            event = "interrupt";
            break;
          }
        } else {
          this.quietInSuspect++;
          if (this.quietInSuspect >= this.recoverSilenceFrames) {
            // Brief cough / desk tap / single-syllable click — recover smoothly without interrupting.
            for (const c of this.suspectChunks) this.writePreRoll(c);
            this.suspectChunks = [];
            this.suspectSamples = 0;
            this.voicedStreak = 0;
            this.totalVoicedInSuspect = 0;
            this.quietInSuspect = 0;
            this.stage = "idle";
            event = event === "duck" ? "none" : "unduck";
          }
        }
      }
    }

    return { stage: this.stage, event, ...(preRollPcm ? { preRollPcm } : {}), rms: lastRms };
  }

  private writePreRoll(samples: Float32Array): void {
    const cap = this.preRoll.length;
    for (let i = 0; i < samples.length; i++) {
      this.preRoll[this.preRollPos] = samples[i]!;
      this.preRollPos = (this.preRollPos + 1) % cap;
      if (this.preRollFilled < cap) this.preRollFilled++;
    }
  }

  private appendSuspectFrame(frame: Float32Array): void {
    if (this.suspectSamples + frame.length > this.maxSuspectSamples) return;
    const copy = new Float32Array(frame.length);
    copy.set(frame);
    this.suspectChunks.push(copy);
    this.suspectSamples += copy.length;
  }
}

export interface BargeInMonitorHandlers {
  onDuck(ducked: boolean): void;
  /** Take the origin's microphone lease, before the microphone is asked for. */
  acquire(signal: AbortSignal): Promise<MicrophoneSession>;
  /** The microphone was opened or closed here. */
  onMicrophone?(): void;
  /** Called on confirmed barge-in: the live AEC MediaStream and its lease now belong to the callee. */
  onInterrupt(payload: { preRollPcm: Float32Array; stream: MediaStream | null; lease: MicrophoneSession | null }): void;
  onLevel?(level: number): void;
  getOutputLevel(): number;
  isOutputSpeaking(): boolean;
}

/**
 * Lightweight microphone barge-in monitor used while TTS speaks during a consented voice session.
 * Uses WebRTC AEC (`echoCancellation: true`) + the existing `voice-pcm-worklet.js` in `capture` mode
 * and feeds frames into `BargeInDetector`.
 */
export class BargeInMonitor {
  private active = false;
  private generation = 0;
  private abort: AbortController | null = null;
  private lease: MicrophoneSession | null = null;
  private context: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private worklet: AudioWorkletNode | null = null;
  private sequence = 0;
  private readonly detector: BargeInDetector;
  private readonly handlers: BargeInMonitorHandlers;

  constructor(handlers: BargeInMonitorHandlers, options?: BargeInDetectorOptions) {
    this.handlers = handlers;
    this.detector = new BargeInDetector(options);
  }

  get running(): boolean { return this.active; }
  get microphoneActive(): boolean { return !!this.stream?.getAudioTracks().some(track => track.readyState === "live"); }

  async start(workletUrl: string): Promise<boolean> {
    if (this.active) return true;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx || typeof AudioWorkletNode === "undefined" || !navigator.mediaDevices?.getUserMedia) return false;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return false;

    const gen = ++this.generation;
    this.active = true;
    const abort = this.abort = new AbortController();
    this.detector.reset(true);
    /** The lease while no stream is kept here; a stop in that time gives it back once the request has settled. */
    let lease: MicrophoneSession | null = null;

    try {
      const ctx = this.context = new AudioCtx({ latencyHint: "interactive" });
      await ctx.resume().catch(() => {});
      // stop() already tore this graph down; whatever is active now belongs to a newer start.
      if (gen !== this.generation) return false;
      if (ctx.state !== "running" || !ctx.audioWorklet) { this.stop(); return false; }
      await ctx.audioWorklet.addModule(workletUrl);
      if (gen !== this.generation) return false;
      lease = await this.handlers.acquire(abort.signal);
      if (gen !== this.generation) return false;
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
      if (gen !== this.generation) {
        stream.getTracks().forEach(t => t.stop());
        return false;
      }
      this.stream = stream;
      this.lease = lease;
      lease = null;
      const source = this.source = ctx.createMediaStreamSource(stream);
      const worklet = this.worklet = new AudioWorkletNode(ctx, "tendriller-voice-pcm", {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: "explicit",
      });
      const seq = ++this.sequence;
      worklet.port.onmessage = event => {
        if (!this.active || gen !== this.generation) return;
        const msg = event.data;
        if (!msg || msg.sequence !== seq) return;
        if (msg.type === "level" && typeof msg.level === "number") {
          this.handlers.onLevel?.(msg.level);
          return;
        }
        if (msg.type === "pcm" && msg.samples instanceof ArrayBuffer) {
          if (!this.handlers.isOutputSpeaking()) return;
          const res = this.detector.push(new Float32Array(msg.samples), this.handlers.getOutputLevel());
          if (res.event === "duck") {
            this.handlers.onDuck(true);
          } else if (res.event === "unduck") {
            this.handlers.onDuck(false);
          } else if (res.event === "interrupt") {
            const preRollPcm = res.preRollPcm ?? this.detector.snapshotCapturedPcm();
            // Hand off the live AEC MediaStream directly (zero teardown / zero second getUserMedia gap!).
            this.handlers.onInterrupt({ preRollPcm, ...this.handoff() });
          }
        }
      };
      source.connect(worklet);
      worklet.connect(ctx.destination);
      worklet.port.postMessage({ type: "capture", enabled: true, sequence: seq });
      this.handlers.onMicrophone?.();
      return true;
    } catch {
      if (gen === this.generation) this.stop();
      return false;
    } finally { lease?.release(); }
  }

  /** Detach the worklet/AudioContext while keeping the live MediaStream open for zero-gap capture handoff. */
  private handoff(): { stream: MediaStream | null; lease: MicrophoneSession | null } {
    const { stream, lease } = this;
    this.stream = this.lease = null;
    this.teardownAudioGraph();
    return { stream, lease };
  }

  stop(): void {
    const { stream, lease } = this.handoff();
    stream?.getTracks().forEach(t => t.stop());
    lease?.release();
    if (stream) this.handlers.onMicrophone?.();
  }

  private teardownAudioGraph(): void {
    if (!this.active && !this.worklet && !this.context) return;
    this.active = false;
    ++this.generation;
    this.abort?.abort();
    this.abort = null;
    this.detector.reset(true);
    try { this.worklet?.port.postMessage({ type: "close" }); this.worklet?.port.close(); this.worklet?.disconnect(); this.source?.disconnect(); } catch { /* ignore */ }
    this.worklet = null;
    this.source = null;
    if (this.context) {
      const ctx = this.context;
      this.context = null;
      void ctx.close().catch(() => {});
    }
  }
}
