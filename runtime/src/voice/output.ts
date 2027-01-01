import type { PhononTTS } from "phonon-tts";
import type { Bus } from "../types";
import { SpeechTextChunker } from "./speech-streamer";
import type { SpeechMediaSessionOptions, SpeechOutput, SpeechOutputStream, SpeechStatus, VoicePreferencesApi } from "./types";
export type { SpeechMediaSessionOptions, SpeechOutput, SpeechOutputStream, SpeechStatus } from "./types";

const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const NEURAL_MODEL = "hf://gradium/phonon-31m-en@92741c5b07d085ff840e26fea8ce43110b87852f";
const readyMessage = "Neural voice is ready. English speech is generated on this device.";
const DUCK_GAIN = 0.22;
const MAX_LOOKAHEAD_SEC = 1.1;
const RECENT_SPOKEN_MAX_CHARS = 360;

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
  drainRemaining(): string[];
  waitNext(): Promise<void>;
  cancel(): void;
}

/** Browser speech is immediate; neural English speech is an optional device preference with one unified streaming playback core. */
export function createSpeechOutput(base: string, bus: Bus, preferences: VoicePreferencesApi,
  moduleLoader: (url: string) => Promise<typeof import("phonon-tts")> = url => import(/* @vite-ignore */ url),
  mediaOptions?: SpeechMediaSessionOptions): SpeechOutput {
  const prefs = () => preferences.get();
  let enabled = prefs().voice === "neural";
  let status: SpeechStatus = { enabled, state: "idle", message: enabled ? "Natural voice is enabled. Prepare it once to cache about 65 MB on this device." : "Browser voice is ready. Natural voice is an optional download." };
  let model: PhononTTS | null = null;
  let loading: Promise<PhononTTS> | null = null;
  let context: AudioContext | null = null;
  let masterGain: GainNode | null = null;
  let generation: AbortController | null = null;
  let queue = Promise.resolve();
  let epoch = 0;
  let disposed = false;
  let loadEpoch = 0;
  const sources = new Set<AudioBufferSourceNode>();
  const browserUtterances = new Set<SpeechSynthesisUtterance>();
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
    status = { enabled, state, message };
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

  const load = (): Promise<PhononTTS> => {
    if (model) return Promise.resolve(model);
    if (loading) return loading;
    const token = ++loadEpoch;
    report("loading", "Preparing natural voice — about 65 MB on first use. Browser speech is available while it downloads.");
    // Keep the upstream ES modules, workers, Wasm and notices together. This import
    // stays native/lazy so browser-only users do not download the neural runtime.
    const url = new URL("tts/index.js", new URL(base, location.href)).href;
    let timer: ReturnType<typeof setTimeout>;
    let expired = false;
    const task = (async () => {
      if (typeof Worker === "undefined" || typeof WebAssembly === "undefined" || typeof AudioContext === "undefined") {
        throw new Error("Neural speech is not supported by this browser");
      }
      const { PhononTTS } = await moduleLoader(url);
      if (token !== loadEpoch || !enabled) throw new Error("Voice setup cancelled");
      const threads = typeof crossOriginIsolated === "boolean" && crossOriginIsolated ? "auto" : 1;
      const loaded = await PhononTTS.load({
        lang: "en", model: NEURAL_MODEL, device: "auto", quant: "q8", threads,
        onProgress: p => {
          if (token !== loadEpoch) return;
          const size = p.total ? ` of ${(p.total / 1e6).toFixed(1)} MB` : " MB";
          report("loading", `Preparing neural voice: ${(p.loaded / 1e6).toFixed(1)}${size}${p.cached ? " (cached)" : ""}.`);
        },
      });
      if (token !== loadEpoch || !enabled) { loaded.dispose(); throw new Error("Voice setup cancelled"); }
      return loaded;
    })();
    // A failed or stalled download must never leave the speech queue stuck forever.
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        if (token === loadEpoch) ++loadEpoch;
        reject(new Error("Voice download timed out"));
      }, 120_000);
    });
    const pending = Promise.race([task, timeout]).then(loaded => {
      if (token !== loadEpoch || !enabled) { loaded.dispose(); throw new Error("Voice setup cancelled"); }
      model = loaded;
      report("ready", readyMessage);
      return loaded;
    }).catch(error => {
      if (enabled && (token === loadEpoch || (expired && token + 1 === loadEpoch))) report("error", "Neural voice could not load. Using the browser voice; choose Try neural voice to retry.");
      throw error;
    }).finally(() => {
      clearTimeout(timer);
      if (loading === pending) loading = null;
    });
    loading = pending;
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

  const browserSpeak = (text: string, options?: { deferComplete?: () => boolean; onDone?: (completed: boolean) => void }) => {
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
      browserUtterances.add(utterance);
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

  const drainBrowserStream = async (segments: SegmentQueue, active: () => boolean) => {
    let streamOpen = true;
    let spokeAny = false;
    let lastCompleted = true;
    try {
      while (active()) {
        for (let seg = segments.shift(); seg !== undefined && active(); seg = segments.shift()) {
          spokeAny = true;
          browserSpeak(seg, {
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
  };

  /** Schedule one PhononTTS text segment onto `ctx` using a shared monotonic `cursor.at` for gapless streaming. */
  const synthesizeNeuralSegment = async (
    tts: PhononTTS,
    ctx: AudioContext,
    text: string,
    abort: AbortController,
    active: () => boolean,
    cursor: { at: number; played: boolean },
  ): Promise<void> => {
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
        if (ctx.state !== "running") throw new Error("Audio playback paused");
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
        cursor.played = true;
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
          if (enabled) report("idle", "Neural voice stopped. It will reload from cache for the next reply.");
        }
      }
      void iterator.return?.().catch(() => {});
    }
  };

  const canUseNeuralNow = (): boolean =>
    enabled && /^en(?:-|$)/i.test(language()) && status.state !== "error";

  /**
   * Single unified playback engine shared by both `speak(text)` and `beginStream()`.
   * Uses PhononTTS on a continuous gapless AudioContext timeline when prepared, with
   * automatic browser SpeechSynthesis streaming fallback when neural isn't ready/available.
   */
  const runPlaybackSession = async (segments: SegmentQueue, token: number) => {
    const active = () => !segments.aborted && !disposed && token === epoch && prefs().audio !== false;
    if (!active()) return;
    activeCancel = segments.cancel;
    const hasBrowserFallback = Boolean(window.speechSynthesis && typeof SpeechSynthesisUtterance !== "undefined");

    if (!canUseNeuralNow()) {
      try { await drainBrowserStream(segments, active); }
      finally { if (activeCancel === segments.cancel) activeCancel = null; }
      return;
    }
    if (!model && hasBrowserFallback) {
      // Do not delay a live conversation while the neural model downloads; warm it in background for future replies.
      void load().catch(() => {});
      try { await drainBrowserStream(segments, active); }
      finally { if (activeCancel === segments.cancel) activeCancel = null; }
      return;
    }

    const abort = new AbortController();
    generation = abort;
    let completed = false;
    const cursor = { at: 0, played: false };
    let currentSeg: string | null = null;
    try {
      const tts = await waitFor(load(), abort.signal);
      if (!active()) return;
      const ctx = audioContext();
      if (ctx.state !== "running") await Promise.race([ctx.resume().catch(() => {}), pause(3000)]);
      if (!active()) return;
      if (ctx.state !== "running") {
        // Autoplay permission is independent of the model: keep it ready for the next reply after a tap.
        report("ready", "Neural voice is ready. Tap the page to allow audio; using the browser voice for this reply.");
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

      let sawSegment = false;
      while (active()) {
        const seg = segments.shift();
        if (seg !== undefined) {
          sawSegment = true;
          currentSeg = seg;
          await synthesizeNeuralSegment(tts, ctx, seg, abort, active, cursor);
          currentSeg = null;
          continue;
        }
        if (segments.done) break;
        await segments.waitNext();
      }
      if (active() && sawSegment && !cursor.played) throw new Error("No neural audio was produced");
      if (active() && cursor.played) {
        while (active() && ctx.currentTime < cursor.at && ctx.state === "running") await pause(25);
        completed = active() && ctx.currentTime >= cursor.at;
      }
    } catch {
      if (!active()) return;
      model?.dispose();
      model = null;
      report("error", "Neural voice is unavailable. Using the browser voice; tap Try neural voice to retry.");
      // Never repeat a partially played reply in a second voice.
      if (!cursor.played) {
        const rest = [currentSeg, ...segments.drainRemaining()].filter((s): s is string => Boolean(s));
        for (const seg of rest) browserSpeak(seg);
      }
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
      drainRemaining: () => pending.splice(0),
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
        cancel();
        if (token === epoch) interrupt();
      },
    };
  };

  const api: SpeechOutput = {
    get status() { return { ...status }; },
    get speaking() { return neuralSpeaking || browserUtterances.size > 0 || !!window.speechSynthesis?.speaking; },
    get outputLevel() { return liveOutputLevel; },
    get recentSpoken() { return recentSpokenBuf; },
    async enable() {
      if (disposed) throw new Error("Speech output is disposed");
      stop(); preferences.update({ voice: "neural" }); unlock();
      if (model) report("ready", readyMessage);
      else await load();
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
        drainRemaining: () => items.splice(0),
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
      enabled = next.voice === "neural";
      ++loadEpoch; loading = null; model?.dispose(); model = null;
      report("idle", enabled ? "Natural voice is enabled. Prepare it once to cache about 65 MB on this device."
        : "Using the browser voice. The downloaded neural model stays cached.");
    }
    previous = next;
  });
  const release = () => {
    stop(); ++loadEpoch; loading = null; model?.dispose(); model = null;
    report("idle", enabled ? "Neural voice will reload from cache for the next reply." : "Using the browser voice.");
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
