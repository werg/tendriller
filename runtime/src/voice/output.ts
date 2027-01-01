import type { Bus } from "../types";
import { AtlasTTS, type AtlasTtsLoadOptions, type StreamingTtsEngine } from "./atlas-tts.ts";
import { SpeechTextChunker } from "./speech-streamer.ts";
import type { SpeechMediaSessionOptions, SpeechOutput, SpeechOutputStream, SpeechStatus, VoiceOutputEngine, VoicePreferencesApi } from "./types";
export type { SpeechMediaSessionOptions, SpeechOutput, SpeechOutputStream, SpeechStatus } from "./types";

const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const NEURAL_MODEL = "hf://gradium/phonon-31m-en@92741c5b07d085ff840e26fea8ce43110b87852f";
const DUCK_GAIN = 0.22;
const MAX_LOOKAHEAD_SEC = 1.1;
const RECENT_SPOKEN_MAX_CHARS = 360;
/** Longest wait for browser speech to end before a local voice starts; some engines never report the end. */
const BROWSER_SPEECH_WAIT_MS = 30_000;
/** The system took the audio device (a call, another app): the voice model itself is fine. */
class AudioPausedError extends Error {}

type LocalTtsEngine = Exclude<VoiceOutputEngine, "browser">;

const ENGINE_COPY: Record<LocalTtsEngine, {
  idle: string;
  loading: string;
  progressPrefix: string;
  ready: string;
  errorLoad: string;
  errorRuntime: string;
  stopped: string;
  autoplay: string;
  pagehide: string;
}> = {
  neural: {
    idle: "Natural voice is enabled. Prepare it once to cache about 65 MB on this device.",
    loading: "Preparing natural voice — about 65 MB on first use. Browser speech is available while it downloads.",
    progressPrefix: "Preparing neural voice",
    ready: "Neural voice is ready. English speech is generated on this device.",
    errorLoad: "Neural voice could not load. Using the browser voice; choose Try neural voice to retry.",
    errorRuntime: "Neural voice is unavailable. Using the browser voice; tap Try neural voice to retry.",
    stopped: "Neural voice stopped. It will reload from cache for the next reply.",
    autoplay: "Neural voice is ready. Tap the page to allow audio; using the browser voice for this reply.",
    pagehide: "Neural voice will reload from cache for the next reply.",
  },
  fast: {
    idle: "Fast voice (Atlas TTS) is enabled. Prepare it once to cache about 9.5 MB on this device.",
    loading: "Preparing fast voice — about 9.5 MB on first use. Browser speech is available while it downloads.",
    progressPrefix: "Preparing fast voice",
    ready: "Fast voice is ready. English speech is generated on this device.",
    errorLoad: "Fast voice could not load. Using the browser voice; choose Fast voice to retry.",
    errorRuntime: "Fast voice is unavailable. Using the browser voice; tap Fast voice to retry.",
    stopped: "Fast voice stopped. It will reload from cache for the next reply.",
    autoplay: "Fast voice is ready. Tap the page to allow audio; using the browser voice for this reply.",
    pagehide: "Fast voice will reload from cache for the next reply.",
  },
};

function idleMessageFor(engine: VoiceOutputEngine): string {
  if (engine === "browser") return "Browser voice is ready. Fast (~9.5 MB) and natural (~65 MB) voices are optional downloads.";
  return ENGINE_COPY[engine].idle;
}

/** Stop waiting even if a worker never acknowledges cancellation or completes a request. */
function waitFor<T>(task: Promise<T>, signal?: AbortSignal, timeoutMs = 0): Promise<T> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clean = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); };
    const abort = () => { clean(); reject(new DOMException("Speech stopped", "AbortError")); };
    task.then(value => { clean(); resolve(value); }, error => { clean(); reject(error); });
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener("abort", abort, { once: true });
    if (timeoutMs) timer = setTimeout(() => { clean(); reject(new Error("Speech worker timed out")); }, timeoutMs);
  });
}

function pcmRms(pcm: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < pcm.length; i++) {
    const s = pcm[i]!;
    sum += s * s;
  }
  return Math.min(1, Math.sqrt(sum / Math.max(1, pcm.length)) * 2.5);
}

interface SegmentQueue {
  readonly done: boolean;
  readonly aborted: boolean;
  shift(): string | undefined;
  waitNext(): Promise<void>;
  cancel(): void;
}

/** Browser speech is immediate; fast (Atlas TTS, ~9.5 MB) and neural (Phonon 31m, ~65 MB) English voices share one unified streaming playback core. */
export function createSpeechOutput(
  base: string,
  bus: Bus,
  preferences: VoicePreferencesApi,
  moduleLoader: (url: string) => Promise<typeof import("phonon-tts")> = url => import(/* @vite-ignore */ url),
  mediaOptions?: SpeechMediaSessionOptions,
  atlasLoader: (options: AtlasTtsLoadOptions) => Promise<StreamingTtsEngine> = opts => AtlasTTS.load(opts),
  pageBase?: string,
): SpeechOutput {
  const prefs = () => preferences.get();
  let engine: VoiceOutputEngine = prefs().voice;
  let enabled = engine !== "browser";
  let status: SpeechStatus = { enabled, engine, state: "idle", message: idleMessageFor(engine) };
  let model: StreamingTtsEngine | null = null;
  let modelEngine: LocalTtsEngine | null = null;
  let loading: Promise<StreamingTtsEngine> | null = null;
  let loadingEngine: LocalTtsEngine | null = null;
  let context: AudioContext | null = null;
  let masterGain: GainNode | null = null;
  let generation: AbortController | null = null;
  let queue = Promise.resolve();
  let epoch = 0;
  let disposed = false;
  let loadEpoch = 0;
  const sources = new Set<AudioBufferSourceNode>();
  /** Utterances handed to the browser, with the `cancel` of the stream each belongs to. */
  const browserUtterances = new Map<SpeechSynthesisUtterance, () => void>();
  let neuralSpeaking = false;
  let ducked = false;
  let liveOutputLevel = 0;
  let activeCancel: (() => void) | null = null;
  let recentSpokenBuf = "";

  const recordSpoken = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    recentSpokenBuf = recentSpokenBuf ? `${recentSpokenBuf} ${trimmed}` : trimmed;
    if (recentSpokenBuf.length > RECENT_SPOKEN_MAX_CHARS) {
      recentSpokenBuf = recentSpokenBuf.slice(-RECENT_SPOKEN_MAX_CHARS);
    }
  };

  const language = () => prefs().language || navigator.language || "en-US";
  const report = (state: SpeechStatus["state"], message: string) => {
    status = { enabled, engine, state, message };
    bus.emit("tts", { ...status });
  };
  let mediaSessionActive = false;
  const syncMediaSession = (speaking: boolean) => {
    const ms = typeof navigator !== "undefined" ? (navigator as Navigator & { mediaSession?: MediaSession }).mediaSession : undefined;
    if (!ms) return;
    if (speaking) {
      mediaSessionActive = true;
      try {
        if (typeof MediaMetadata === "function") {
          const title = mediaOptions?.title || (typeof document !== "undefined" ? document.title : "") || "Assistant";
          ms.metadata = new MediaMetadata({
            title,
            artist: mediaOptions?.artist || "Tendriller Assistant",
            ...(mediaOptions?.artworkUrl ? { artwork: [{ src: mediaOptions.artworkUrl, sizes: "192x192", type: "image/svg+xml" }] } : {}),
          });
        }
        ms.playbackState = "playing";
        ms.setActionHandler("pause", () => stop());
        ms.setActionHandler("stop", () => stop());
        if (mediaOptions?.onPlay) ms.setActionHandler("play", () => mediaOptions.onPlay?.());
      } catch { /* mediaSession optional on older UAs */ }
    } else if (mediaSessionActive) {
      mediaSessionActive = false;
      try {
        ms.playbackState = "none";
        ms.setActionHandler("pause", null);
        ms.setActionHandler("stop", null);
        ms.setActionHandler("play", null);
      } catch { /* ignore */ }
    }
  };
  const emitSpeaking = (speaking: boolean, completed = false, interrupted = false) => {
    syncMediaSession(speaking);
    if (!speaking) {
      liveOutputLevel = 0;
      ducked = false;
    }
    bus.emit("tts_speaking", { speaking, completed, interrupted, ducked });
  };
  const audioContext = () => {
    if (!context || context.state === "closed") {
      context = new AudioContext({ sampleRate: 24000 });
      masterGain = typeof context.createGain === "function" ? context.createGain() : null;
      if (masterGain) {
        masterGain.gain.value = ducked ? DUCK_GAIN : 1;
        masterGain.connect(context.destination);
      }
    }
    return context;
  };
  const destinationNode = (ctx: AudioContext): AudioNode => masterGain ?? ctx.destination;

  const setDucking = (nextDucked: boolean) => {
    if (disposed || ducked === nextDucked) return;
    ducked = nextDucked;
    if (context && masterGain && context.state === "running") {
      try {
        const now = context.currentTime;
        const target = nextDucked ? DUCK_GAIN : 1;
        const duration = nextDucked ? 0.035 : 0.12;
        masterGain.gain.cancelScheduledValues(now);
        masterGain.gain.setValueAtTime(masterGain.gain.value, now);
        masterGain.gain.linearRampToValueAtTime(target, now + duration);
      } catch {
        try { masterGain.gain.value = nextDucked ? DUCK_GAIN : 1; } catch { /* ignore */ }
      }
    }
    bus.emit("tts_duck", { ducked });
  };

  // Resume synchronously in a gesture, before model downloads or asynchronous synthesis.
  const unlock = () => {
    if (disposed || !enabled || prefs().audio === false) return;
    try { void audioContext().resume().catch(() => {}); } catch { /* browser voice can still work */ }
  };
  document.addEventListener("pointerdown", unlock, true);
  document.addEventListener("keydown", unlock, true);

  const load = (target: LocalTtsEngine): Promise<StreamingTtsEngine> => {
    if (model && modelEngine === target) return Promise.resolve(model);
    if (loading && loadingEngine === target) return loading;
    if (model && modelEngine !== target) {
      model.dispose();
      model = null;
      modelEngine = null;
    }
    const token = ++loadEpoch;
    const copy = ENGINE_COPY[target];
    report("loading", copy.loading);
    const loadAbort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let expired = false;
    const task = (async (): Promise<StreamingTtsEngine> => {
      if (typeof Worker === "undefined" || typeof WebAssembly === "undefined" || typeof AudioContext === "undefined") {
        throw new Error("On-device speech is not supported by this browser");
      }
      if (target === "fast") {
        const loaded = await atlasLoader({
          runtimeBase: base,
          pageBase,
          signal: loadAbort.signal,
          onProgress: p => {
            if (token !== loadEpoch || engine !== "fast") return;
            const size = p.total ? ` of ${(p.total / 1e6).toFixed(1)} MB` : " MB";
            report("loading", `${copy.progressPrefix}: ${(p.loaded / 1e6).toFixed(1)}${size}${p.cached ? " (cached)" : ""}.`);
          },
        });
        if (token !== loadEpoch || engine !== "fast") { loaded.dispose(); throw new Error("Voice setup cancelled"); }
        return loaded;
      }
      // Keep the upstream ES modules, workers, Wasm and notices together. This import
      // stays native/lazy so browser-only users do not download the neural runtime.
      const url = new URL("tts/index.js", new URL(base, location.href)).href;
      const { PhononTTS } = await moduleLoader(url);
      if (token !== loadEpoch || engine !== "neural") throw new Error("Voice setup cancelled");
      const threads = typeof crossOriginIsolated === "boolean" && crossOriginIsolated ? "auto" : 1;
      const loaded = await PhononTTS.load({
        lang: "en", model: NEURAL_MODEL, device: "auto", quant: "q8", threads,
        onProgress: p => {
          if (token !== loadEpoch || engine !== "neural") return;
          const size = p.total ? ` of ${(p.total / 1e6).toFixed(1)} MB` : " MB";
          report("loading", `${copy.progressPrefix}: ${(p.loaded / 1e6).toFixed(1)}${size}${p.cached ? " (cached)" : ""}.`);
        },
      });
      if (token !== loadEpoch || engine !== "neural") { loaded.dispose(); throw new Error("Voice setup cancelled"); }
      return loaded;
    })();
    // A failed or stalled download must never leave the speech queue stuck forever.
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        loadAbort.abort();
        if (token === loadEpoch) ++loadEpoch;
        reject(new Error("Voice download timed out"));
      }, 120_000);
    });
    const pending = Promise.race([task, timeout]).then(loaded => {
      if (token !== loadEpoch || engine !== target) { loaded.dispose(); throw new Error("Voice setup cancelled"); }
      model = loaded;
      modelEngine = target;
      report("ready", copy.ready);
      return loaded;
    }).catch(error => {
      loadAbort.abort();
      if (engine === target && (token === loadEpoch || (expired && token + 1 === loadEpoch))) {
        report("error", copy.errorLoad);
      }
      throw error;
    }).finally(() => {
      clearTimeout(timer);
      if (loading === pending) {
        loading = null;
        loadingEngine = null;
      }
    });
    loading = pending;
    loadingEngine = target;
    return pending;
  };

  const stopInternal = (interrupted: boolean) => {
    const wasSpeaking = neuralSpeaking || browserUtterances.size > 0;
    ++epoch;
    neuralSpeaking = false;
    liveOutputLevel = 0;
    ducked = false;
    browserUtterances.clear();
    const cancel = activeCancel;
    activeCancel = null;
    cancel?.();
    generation?.abort();
    generation = null;

    const activeSources = [...sources];
    sources.clear();
    if (interrupted && activeSources.length > 0 && context && masterGain && context.state === "running") {
      // Smooth 18 ms anti-click fade before stopping scheduled audio sources.
      try {
        const now = context.currentTime;
        masterGain.gain.cancelScheduledValues(now);
        masterGain.gain.setValueAtTime(masterGain.gain.value, now);
        masterGain.gain.linearRampToValueAtTime(0.0001, now + 0.018);
        const gainRef = masterGain;
        const ctxRef = context;
        setTimeout(() => {
          for (const source of activeSources) { try { source.stop(); source.disconnect(); } catch { /* already ended */ } }
          if (ctxRef === context && gainRef === masterGain && ctxRef.state === "running" && !ducked) {
            try {
              const t = ctxRef.currentTime;
              gainRef.gain.cancelScheduledValues(t);
              gainRef.gain.setValueAtTime(1, t);
            } catch { /* ignore */ }
          }
        }, 20);
      } catch {
        for (const source of activeSources) { try { source.stop(); source.disconnect(); } catch { /* already ended */ } }
      }
    } else {
      for (const source of activeSources) { try { source.stop(); source.disconnect(); } catch { /* already ended */ } }
      if (context && masterGain && context.state === "running") {
        try {
          const t = context.currentTime;
          masterGain.gain.cancelScheduledValues(t);
          masterGain.gain.setValueAtTime(1, t);
        } catch { /* ignore */ }
      }
    }
    try { window.speechSynthesis?.cancel(); } catch { /* unavailable */ }
    if (wasSpeaking) emitSpeaking(false, false, interrupted);
    else syncMediaSession(false);
  };

  const stop = () => stopInternal(false);
  const interrupt = () => stopInternal(true);

  const browserSpeak = (text: string, owner: () => void, options?: { deferComplete?: () => boolean; onDone?: (completed: boolean) => void }) => {
    try {
      if (prefs().audio === false || !window.speechSynthesis || typeof SpeechSynthesisUtterance === "undefined") {
        options?.onDone?.(false);
        return;
      }
      try { if (window.speechSynthesis.paused) window.speechSynthesis.resume(); } catch { /* ignore */ }
      recordSpoken(text);
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = language();
      const token = epoch;
      browserUtterances.set(utterance, owner);
      utterance.onstart = () => {
        if (token === epoch && browserUtterances.has(utterance)) {
          liveOutputLevel = 0.35;
          emitSpeaking(true);
        }
      };
      const finish = (completed: boolean) => {
        if (token !== epoch || !browserUtterances.delete(utterance)) return;
        options?.onDone?.(completed);
        if (browserUtterances.size === 0 && !neuralSpeaking && !options?.deferComplete?.()) {
          emitSpeaking(false, completed);
        }
      };
      utterance.onend = () => finish(true);
      utterance.onerror = () => finish(false);
      liveOutputLevel = 0.35;
      emitSpeaking(true);
      window.speechSynthesis.speak(utterance);
    } catch {
      browserUtterances.clear();
      options?.onDone?.(false);
      emitSpeaking(false);
    }
  };

  /** Speak `first`, then every segment as it arrives, in the browser voice. Returns whether any was spoken. */
  const drainBrowserStream = async (segments: SegmentQueue, active: () => boolean, first: string[] = []): Promise<boolean> => {
    let streamOpen = true;
    let spokeAny = false;
    let lastCompleted = true;
    try {
      while (active()) {
        const next = () => first.shift() ?? segments.shift();
        for (let seg = next(); seg !== undefined && active(); seg = next()) {
          spokeAny = true;
          browserSpeak(seg, segments.cancel, {
            deferComplete: () => streamOpen,
            onDone: ok => { if (!ok) lastCompleted = false; },
          });
        }
        if (segments.done) break;
        await segments.waitNext();
      }
    } finally {
      streamOpen = false;
      if (active() && spokeAny && browserUtterances.size === 0 && !neuralSpeaking) {
        emitSpeaking(false, lastCompleted);
      }
    }
    return spokeAny;
  };

  /** Never start a local voice over browser speech that is still being read out. */
  const browserSpeechEnded = async (active: () => boolean) => {
    const until = Date.now() + BROWSER_SPEECH_WAIT_MS;
    while (active() && browserUtterances.size > 0 && window.speechSynthesis?.speaking && Date.now() < until) await pause(50);
  };

  /** Schedule one local streaming TTS segment (AtlasTTS or PhononTTS) onto `ctx` using a shared monotonic `cursor.at`. */
  const synthesizeStreamingSegment = async (
    tts: StreamingTtsEngine,
    target: LocalTtsEngine,
    ctx: AudioContext,
    text: string,
    abort: AbortController,
    active: () => boolean,
    cursor: { at: number; played: boolean; segmentPlayed: boolean },
  ): Promise<void> => {
    cursor.segmentPlayed = false;
    recordSpoken(text);
    const stream = tts.stream(text, { signal: abort.signal });
    const iterator = stream[Symbol.asyncIterator]();
    let streamAborted = false;
    try {
      for (;;) {
        const item = await waitFor(iterator.next(), abort.signal, 30_000);
        if (item.done) break;
        const pcm = item.value;
        if (!active()) break;
        // Limit scheduled audio lookahead so Stop and user speech barge-in interrupt promptly.
        while (cursor.at - ctx.currentTime > MAX_LOOKAHEAD_SEC && active() && ctx.state === "running") await pause(25);
        if (!active()) break;
        if (ctx.state !== "running") throw new AudioPausedError("Audio playback paused");
        const buffer = ctx.createBuffer(1, pcm.length, tts.sampleRate);
        buffer.copyToChannel(new Float32Array(pcm), 0);
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(destinationNode(ctx));
        sources.add(source);
        const chunkLevel = pcmRms(pcm);
        source.onended = () => {
          sources.delete(source);
          source.disconnect();
          if (sources.size === 0) liveOutputLevel = 0;
        };
        cursor.at = Math.max(cursor.at, ctx.currentTime + .02);
        source.start(cursor.at);
        liveOutputLevel = chunkLevel;
        if (!neuralSpeaking) { neuralSpeaking = true; emitSpeaking(true); }
        cursor.at += buffer.duration;
        cursor.played = cursor.segmentPlayed = true;
      }
    } catch (err) {
      streamAborted = true;
      throw err;
    } finally {
      if (streamAborted || !active()) abort.abort();
      try { await waitFor(stream.done.catch(() => {}), undefined, 1000); }
      catch {
        tts.dispose();
        if (model === tts) {
          model = null;
          modelEngine = null;
          if (engine === target) report("idle", ENGINE_COPY[target].stopped);
        }
      }
      void iterator.return?.().catch(() => {});
    }
  };

  const activeLocalEngine = (): LocalTtsEngine | null =>
    engine !== "browser" && /^en(?:-|$)/i.test(language()) && status.state !== "error" ? engine : null;

  /**
   * Single unified playback engine shared by both `speak(text)` and `beginStream()`.
   * Uses the selected local streaming TTS engine (AtlasTTS or PhononTTS) on a continuous gapless
   * AudioContext timeline when prepared, with automatic browser SpeechSynthesis streaming fallback.
   */
  const runPlaybackSession = async (segments: SegmentQueue, token: number) => {
    const active = () => !segments.aborted && !disposed && token === epoch && prefs().audio !== false;
    if (!active()) return;
    activeCancel = segments.cancel;
    const hasBrowserFallback = Boolean(window.speechSynthesis && typeof SpeechSynthesisUtterance !== "undefined");
    const target = activeLocalEngine();

    if (!target) {
      try { await drainBrowserStream(segments, active); }
      finally { if (activeCancel === segments.cancel) activeCancel = null; }
      return;
    }
    if ((!model || modelEngine !== target) && hasBrowserFallback) {
      // Do not delay a live conversation while the local model downloads; warm it in background for future replies.
      void load(target).catch(() => {});
      try { await drainBrowserStream(segments, active); }
      finally { if (activeCancel === segments.cancel) activeCancel = null; }
      return;
    }

    const abort = new AbortController();
    generation = abort;
    let completed = false;
    const cursor = { at: 0, played: false, segmentPlayed: false };
    /** Segments taken from the queue that produced no sound. */
    const unheard: string[] = [];
    try {
      const tts = await waitFor(load(target), abort.signal);
      await browserSpeechEnded(active);
      if (!active()) return;
      const ctx = audioContext();
      if (ctx.state !== "running") await Promise.race([ctx.resume().catch(() => {}), pause(3000)]);
      if (!active()) return;
      if (ctx.state !== "running") {
        // Autoplay permission is independent of the model: keep it ready for the next reply after a tap.
        report("ready", ENGINE_COPY[target].autoplay);
        await drainBrowserStream(segments, active);
        return;
      }
      if (masterGain && !ducked) {
        try {
          const t = ctx.currentTime;
          masterGain.gain.cancelScheduledValues(t);
          masterGain.gain.setValueAtTime(1, t);
        } catch { /* ignore */ }
      }
      cursor.at = ctx.currentTime + .03;

      while (active()) {
        const seg = segments.shift();
        if (seg !== undefined) {
          unheard.push(seg);
          await synthesizeStreamingSegment(tts, target, ctx, seg, abort, active, cursor);
          // Once anything has been heard, a silent segment (an emoji, a lone dash) has nothing to say.
          if (cursor.played) unheard.length = 0;
          continue;
        }
        if (segments.done) break;
        await segments.waitNext();
      }
      if (active() && unheard.length > 0) throw new Error("No local speech audio was produced");
      if (active() && cursor.played) {
        while (active() && ctx.currentTime < cursor.at && ctx.state === "running") await pause(25);
        completed = active() && ctx.currentTime >= cursor.at;
      }
    } catch (error) {
      if (!active()) return;
      if (error instanceof AudioPausedError) {
        // Drop what was scheduled, or it would play over a later reply once audio resumes.
        for (const source of sources) { try { source.stop(); source.disconnect(); } catch { /* already ended */ } }
        sources.clear();
        report("ready", ENGINE_COPY[target].autoplay);
      } else {
        model?.dispose();
        model = null;
        modelEngine = null;
        report("error", ENGINE_COPY[target].errorRuntime);
      }
      // Let scheduled audio finish, then read the rest, including text still to arrive, in the
      // browser voice. A segment that was partly heard is never repeated.
      while (active() && context?.state === "running" && context.currentTime < cursor.at && cursor.played) await pause(25);
      if (!active()) return;
      if (cursor.segmentPlayed) unheard.length = 0;
      const was = neuralSpeaking;
      neuralSpeaking = false;
      const spoke = await drainBrowserStream(segments, active, unheard);
      if (was && !spoke && active() && browserUtterances.size === 0) emitSpeaking(false, false);
    } finally {
      abort.abort();
      if (activeCancel === segments.cancel) activeCancel = null;
      if (generation === abort) {
        const was = neuralSpeaking;
        neuralSpeaking = false;
        generation = null;
        if (was && browserUtterances.size === 0) emitSpeaking(false, completed);
      }
    }
  };

  const beginStream = (): SpeechOutputStream => {
    const chunker = new SpeechTextChunker();
    const pending: string[] = [];
    let ended = false;
    let aborted = false;
    let started = false;
    let wakeResolver: (() => void) | null = null;
    const token = epoch;

    const wake = () => { const r = wakeResolver; wakeResolver = null; r?.(); };
    const cancel = () => {
      if (aborted) return;
      aborted = true;
      ended = true;
      pending.length = 0;
      wake();
    };
    const segQueue: SegmentQueue = {
      get done() { return ended; },
      get aborted() { return aborted; },
      shift: () => pending.shift(),
      waitNext: () => new Promise(resolve => {
        if (pending.length > 0 || ended || aborted || token !== epoch || disposed) { resolve(); return; }
        wakeResolver = resolve;
      }),
      cancel,
    };

    const ensureStarted = () => {
      if (started || aborted || disposed || prefs().audio === false) return;
      started = true;
      queue = queue.then(() => runPlaybackSession(segQueue, token)).catch(() => {});
    };

    const enqueue = (chunks: string[]) => {
      if (aborted || disposed || prefs().audio === false || chunks.length === 0) return;
      pending.push(...chunks);
      ensureStarted();
      wake();
    };

    return {
      get active() { return !aborted && !ended && !disposed && token === epoch; },
      get spokenText() { return chunker.spokenText; },
      push(delta: string) {
        if (aborted || ended || disposed || !delta) return;
        enqueue(chunker.pushDelta(delta));
      },
      update(fullText: string) {
        if (aborted || ended || disposed || !fullText) return;
        enqueue(chunker.updateFullText(fullText));
      },
      end() {
        if (ended || aborted) return;
        const tail = chunker.finish();
        if (tail.length > 0) pending.push(...tail);
        ended = true;
        if (pending.length > 0) ensureStarted();
        wake();
      },
      abort() {
        // Only what this stream is saying stops; one still waiting its turn just leaves the queue.
        const audible = activeCancel === cancel || [...browserUtterances.values()].includes(cancel);
        cancel();
        if (token === epoch && audible) interrupt();
      },
    };
  };

  const api: SpeechOutput = {
    get status() { return { ...status }; },
    get speaking() { return neuralSpeaking || browserUtterances.size > 0 || !!window.speechSynthesis?.speaking; },
    get outputLevel() { return liveOutputLevel; },
    get recentSpoken() { return recentSpokenBuf; },
    async enable(target: LocalTtsEngine = "neural") {
      if (disposed) throw new Error("Speech output is disposed");
      stop(); preferences.update({ voice: target }); unlock();
      if (model && modelEngine === target) report("ready", ENGINE_COPY[target].ready);
      else await load(target);
    },
    disable() {
      stop(); preferences.update({ voice: "browser" });
    },
    stop,
    interrupt,
    setDucking,
    dispose() {
      if (disposed) return;
      disposed = true; release(); offPreferences();
      document.removeEventListener("pointerdown", unlock, true);
      document.removeEventListener("keydown", unlock, true);
      window.removeEventListener("pagehide", release);
    },
    speak(text) {
      if (disposed || !text || prefs().audio === false) return;
      const reply = String(text).trim();
      if (!reply) return;
      const token = epoch;
      const items = [reply];
      let cancelled = false;
      const single: SegmentQueue = {
        get done() { return true; },
        get aborted() { return cancelled; },
        shift: () => items.shift(),
        waitNext: () => Promise.resolve(),
        cancel: () => { cancelled = true; items.length = 0; },
      };
      queue = queue.then(() => runPlaybackSession(single, token)).catch(() => {});
    },
    beginStream,
  };
  let previous = prefs();
  const offPreferences = preferences.on(next => {
    if (next.audio !== previous.audio || next.language !== previous.language || next.voice !== previous.voice) stop();
    if (next.voice !== previous.voice) {
      engine = next.voice;
      enabled = engine !== "browser";
      ++loadEpoch; loading = null; loadingEngine = null;
      model?.dispose(); model = null; modelEngine = null;
      report("idle", enabled ? ENGINE_COPY[engine as LocalTtsEngine].idle
        : "Using the browser voice. Any downloaded voice model stays cached.");
    }
    previous = next;
  });
  const release = () => {
    stop(); ++loadEpoch; loading = null; loadingEngine = null;
    model?.dispose(); model = null; modelEngine = null;
    report("idle", enabled ? ENGINE_COPY[engine as LocalTtsEngine].pagehide : "Using the browser voice.");
    if (context) {
      const closing = context;
      context = null;
      masterGain = null;
      void closing.close().catch(() => {});
    }
  };
  window.addEventListener("pagehide", release);
  return api;
}
