import type { RuntimeApi, RuntimeArtifactFeatures } from "../../../contract/index.ts";
import { createSpeechOutput } from "./output";
import { createPreferences } from "./preferences";
import { SpeechCapture, classifyCaptureError, type CaptureHandlers } from "./capture";
import { getSharedSpeechWorker, decodeAudioToPcm16k } from "./shared-worker";
import { WakeWordCapture } from "./wakeword";
import { LocalWakeCapture } from "./local-wake";
import { LiveKitWakeCapture } from "./livekit-wake";
import { BargeInMonitor, isLikelySelfEcho, isStopOnlyCommand } from "./barge-in";
import { acquireMicrophoneSession, type MicrophoneSession } from "./microphone";
import {
  listWakeWordModels,
  loadSpeechResources,
  loadTinyAsrResources,
  loadWakeWordResources,
  resolveTinyAsrPack,
  SPEECH_DOWNLOAD_BYTES,
  SPEECH_LANGUAGES,
  tinyAsrDownloadBytes,
  WAKEWORD_ENGINE_BYTES,
} from "./resources";
import { selectAsrEngine } from "./asr-engine";
import type {
  AsrEngineId,
  BargeInMode,
  SpeechOutputStream,
  SpeechStatus,
  StartWakeSettings,
  VoiceAdapter,
  VoiceConsent,
  VoiceConsentMode,
  VoiceOptions,
  VoiceOutputEngine,
  VoiceStatus,
  WakeMode,
  WakeState,
} from "./types";

export type * from "./types";
export { matchWakePhrase } from "./wakeword";
export { mountVoiceControls } from "./controls";
export { createStreamTranscriber } from "./transcriber";
export { ContinuousPcmSegmenter, PcmResampler, PcmVoiceSegmenter } from "./pcm";
export type { ContinuousPcmSegment } from "./pcm";
export { SpeechTextChunker, sanitizeForSpeech } from "./speech-streamer";
export { BargeInDetector, BargeInMonitor, isLikelySelfEcho, isStopOnlyCommand } from "./barge-in";
export {
  SPEECH_DOWNLOAD_BYTES,
  SPEECH_MODEL_BYTES,
  SPEECH_LANGUAGES,
  TINYASR_DOWNLOAD_BYTES,
  TINYASR_LANGUAGES,
  TINYASR_PACKS,
  WAKEWORD_ENGINE_BYTES,
  WAKEWORD_MODELS,
  resolveTinyAsrPack,
  listWakeWordModels,
} from "./resources";
export { dictate, transcribeAudio, bindDictation } from "./dictation";
export { SPEECH_ENGINE_CATALOG, UnsupportedLanguageError, resolveSpeechLanguage, isBrowserLocalAvailable, selectAsrEngine } from "./asr-engine";
export { classifyCaptureError, decodeAudioToPcm16k };

type InputSession = { kind: "capture" | WakeMode; epoch: number; abort: AbortController; lease?: MicrophoneSession; released: boolean };
/** What the consent text names when a custom wake-word model declares no size. */
const UNDISCLOSED_WAKE_MODEL_BYTES = 7_500_000;
const terminal = (state: WakeState) => state === "off" || state === "paused" || state === "error";
const messageOf = (error: unknown) => error instanceof Error ? error.message : "Voice input could not start. You can type instead.";

/**
 * Voice input & output adapter.
 * Creation is inert unless `autoOutput` is requested. Consent follows `consentMode`:
 * "auto" grants immediately (relying on the browser's own permission prompt),
 * "session" remembers approval per purpose/engine for the session, and
 * "prompt" calls `consent` on every start.
 */
export function createVoice(runtime: RuntimeApi, options: VoiceOptions): VoiceAdapter {
  const consentMode: VoiceConsentMode = options.consentMode ?? (options.consent ? "session" : "auto");
  if (consentMode !== "auto" && typeof options.consent !== "function") throw new TypeError("Session and prompt consent require a consent callback");
  const voiceConfig = options.voiceConfig;
  const sessionGrants = new Set<string>();
  const preferences = createPreferences(runtime.identity.page, options.language || undefined);
  preferences.update({ audio: false });
  let disposed = false, operation = 0;
  let bargeInMode: BargeInMode = options.bargeIn ?? "off";
  let userSpokeInSession = false;
  let bargeInCaptureActive = false;
  let lastInterruptedSpoken = "";
  let capture: SpeechCapture | null = null;
  let captureBackend: "tinyasr" | "whistle" | null = null;
  let whistleResources: NonNullable<RuntimeArtifactFeatures["speech"]> | null = null;
  const tinyAsrResourcesCache = new Map<string, Awaited<ReturnType<typeof loadTinyAsrResources>>>();
  let preparation: AbortController | null = null;
  let input: InputSession | null = null;
  const draining = new Set<Promise<void>>();
  let wakeStatus: { state: WakeState; message: string; phrase: string; mode: WakeMode; modelId?: string | null } = {
    state: "off",
    message: "",
    phrase: preferences.get().wakePhrase,
    mode: preferences.get().wakeMode,
    modelId: preferences.get().wakeModel ?? voiceConfig?.wake?.defaultModel ?? "hey_jarvis",
  };
  let captureStatus = { state: "idle", message: "" };
  const language = () => preferences.get().language || voiceConfig?.defaultLanguage || navigator.language || "en-US";
  const preferredAsrEngine = (): AsrEngineId => preferences.get().asrEngine ?? voiceConfig?.asr ?? "auto";
  const activeAsrBackend = (langTag = language()): "tinyasr" | "whistle" =>
    selectAsrEngine(preferredAsrEngine(), langTag, voiceConfig);

  /** An interruption's live stream, between the monitor that opened it and the capture that records it. */
  let handedOver: MediaStream | null = null;
  const microphoneOn = () => !!handedOver?.getAudioTracks().some(track => track.readyState === "live") || bargeInMonitor.microphoneActive || livekit.microphoneActive || local.microphoneActive || wake.microphoneActive || !!capture?.microphoneActive;
  const notify = (status: VoiceStatus) => {
    try { options.status?.({ ...status, microphone: microphoneOn() }); } catch { /* A broken UI observer cannot keep a microphone alive. */ }
  };
  const reportCapture = (state: string, message = "") => {
    captureStatus = { state, message };
    notify({ kind: "capture", state, message });
  };
  const current = (session: InputSession) => !disposed && input === session && !session.abort.signal.aborted && session.epoch === operation;
  const release = (session: InputSession) => {
    if (session.released) return;
    session.released = true;
    // getUserMedia has no cancellation API. Keep ownership until a late native
    // permission result has been received AND its tracks stopped.
    const settled = session.kind === "wakeword"
      ? livekit.microphoneSettled
      : session.kind === "model"
        ? local.microphoneSettled
        : session.kind === "capture"
          ? capture?.microphoneSettled
          : wake.microphoneSettled;
    const drained = Promise.resolve(settled).catch(() => {}).then(async () => {
      const lease = session.lease;
      lease?.release();
      await lease?.settled;
      session.lease = undefined;
      if (!disposed) {
        if (session.kind === "capture") reportCapture(captureStatus.state, captureStatus.message);
        else reportWake(wakeStatus.state, wakeStatus.message);
      }
    });
    draining.add(drained);
    void drained.finally(() => draining.delete(drained));
  };
  const end = (session: InputSession) => {
    if (input === session) input = null;
    session.abort.abort();
    release(session);
  };
  const reportWake = (state: WakeState, message = "") => {
    wakeStatus = { ...wakeStatus, state, message };
    notify({ kind: "wake", state, message });
  };
  const handleWake = (kind: "wakeword" | "model" | "recognizer", state: WakeState, message?: string) => {
    const session = input;
    const matchesSession = session && (
      kind === "wakeword" ? session.kind === "wakeword"
        : kind === "model" ? session.kind === "model"
          : (session.kind === "local" || session.kind === "browser")
    );
    if (terminal(state) && matchesSession) end(session);
    // A stopped, unused engine must not overwrite the other engine's live state.
    if (input && !matchesSession) return;
    reportWake(state, message);
  };
  const deliver = (text: string) => {
    if (disposed || !input || input.abort.signal.aborted) return;
    const fromBargeIn = bargeInCaptureActive;
    bargeInCaptureActive = false;
    if (fromBargeIn) {
      if (isLikelySelfEcho(text, lastInterruptedSpoken)) {
        reportCapture("idle", "");
        return;
      }
      if (isStopOnlyCommand(text)) {
        reportCapture("idle", "Stopped speaking.");
        return;
      }
    }
    try { options.transcript(text); }
    catch { stopInput("error", "The page could not accept the transcript. Stop listening and use typed input."); }
  };
  const emitInterrupt = (reason: "user_speech" | "wake" | "user_stop") => {
    const spokenText = output.recentSpoken;
    lastInterruptedSpoken = spokenText;
    output.interrupt();
    try { options.onInterrupt?.({ reason, spokenText }); } catch { /* ignore */ }
  };
  const shouldMonitorSpeechBargeIn = (): boolean =>
    !disposed
    && (bargeInMode === "speech" || bargeInMode === "auto")
    && userSpokeInSession
    && !livekit.running
    && !capture?.listening
    && typeof document !== "undefined"
    && document.visibilityState === "visible";

  /** Wait for our own earlier microphones to close. An unanswered native permission prompt must not silently queue a new one. */
  const drain = async () => {
    if (!draining.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([Promise.all([...draining]), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("This page's previous microphone is still stopping. Dismiss any permission prompt and tap Start again.")), 1_000);
      })]);
    } finally { if (timer !== undefined) clearTimeout(timer); }
  };

  const bargeInMonitor = new BargeInMonitor({
    async acquire(signal) {
      await drain();
      const lease: MicrophoneSession = await acquireMicrophoneSession({ signal, wake: true, onStop: reason => {
        // A capture that took over the stream took over its lease.
        if (input?.lease === lease) stopInput("paused", reason);
        else bargeInMonitor.stop();
      } });
      const settled = lease.settled.then(() => { draining.delete(settled); });
      draining.add(settled);
      return lease;
    },
    onMicrophone: () => notify({ kind: "output", state: output.speaking ? "speaking" : output.status.state, message: output.status.message, speaking: output.speaking }),
    onDuck: ducked => output.setDucking(ducked),
    onInterrupt: ({ preRollPcm, stream, lease }) => {
      if (disposed) {
        stream?.getTracks().forEach(t => t.stop());
        lease?.release();
        return;
      }
      emitInterrupt("user_speech");
      bargeInCaptureActive = true;
      void startCapture({ seedPcm: preRollPcm, stream, autoFinishOnEou: true }, lease);
    },
    onLevel: options.level ? level => { if (!disposed) try { options.level?.(level); } catch { /* ignore */ } } : undefined,
    getOutputLevel: () => output.outputLevel,
    isOutputSpeaking: () => output.speaking,
  });

  const output = createSpeechOutput(new URL(".", runtime.assetUrl("voice.mjs")).href, { on: () => () => {}, emit(type, payload) {
    // The speech output's own events
    const value = payload as { state?: SpeechStatus["state"]; message?: string; speaking?: unknown; completed?: unknown; interrupted?: unknown; ducked?: unknown };
    if (type === "tts") {
      notify({ kind: "output", state: value.state ?? output.status.state, message: value.message, speaking: output.speaking });
    } else if (type === "tts_duck") {
      notify({ kind: "output", state: output.speaking ? "speaking" : output.status.state, message: output.status.message, speaking: output.speaking, ducked: value.ducked === true });
    } else if (type === "tts_speaking") {
      const nowSpeaking = Boolean(value.speaking);
      notify({
        kind: "output",
        state: nowSpeaking ? "speaking" : output.status.state,
        message: output.status.message,
        speaking: nowSpeaking,
        completed: value.completed === true,
        ...(value.interrupted === true ? { interrupted: true } : {}),
        ...(value.ducked === true ? { ducked: true } : {}),
      });
      // After the report: the monitor makes its own, which must not hide that playback completed.
      if (!nowSpeaking) bargeInMonitor.stop();
      else if (shouldMonitorSpeechBargeIn()) void bargeInMonitor.start(runtime.assetUrl("voice-pcm-worklet.js"));
    }
  } }, preferences, undefined, options.mediaSession, undefined, runtime.identity.base);
  const wake = new WakeWordCapture({
    onState: (state, message) => handleWake("recognizer", state, message),
    onWake: () => emitInterrupt("wake"), onCommand: deliver, isOutputSpeaking: () => output.speaking,
  });
  const local = new LocalWakeCapture({
    onState: (state, message) => handleWake("model", state, message),
    onWake: () => emitInterrupt("wake"), onCommand: deliver, isOutputSpeaking: () => output.speaking,
  });
  const livekit = new LiveKitWakeCapture({
    onState: (state, message) => handleWake("wakeword", state, message),
    onWake: detection => {
      const wasSpeaking = output.speaking;
      if (wasSpeaking) {
        bargeInCaptureActive = detection?.reason === "user_speech";
        emitInterrupt(detection?.reason === "user_speech" ? "user_speech" : "wake");
      } else {
        output.stop();
      }
    },
    onCommand: deliver,
    onPartial: options.partial ? partial => { if (!disposed) try { options.partial?.(partial); } catch { /* ignore */ } } : undefined,
    onLevel: options.level ? level => { if (!disposed) try { options.level?.(level); } catch { /* ignore */ } } : undefined,
    onDuck: ducked => output.setDucking(ducked),
    getBargeInMode: () => bargeInMode,
    getOutputLevel: () => output.outputLevel,
    isOutputSpeaking: () => output.speaking,
  });

  function stopInput(state: WakeState = "off", detail = "") {
    ++operation;
    const session = input;
    const hadCapture = session?.kind === "capture" || preparation !== null;
    input = null;
    bargeInCaptureActive = false;
    preparation?.abort(); preparation = null;
    bargeInMonitor.stop();
    // Detach the operation before callbacks; none can rearm a cancelled session.
    wake.stop(); local.stop(); livekit.stop(); capture?.cancel();
    if (session) { session.abort.abort(); release(session); }
    if (hadCapture) reportCapture(state === "error" ? "error" : "idle", detail);
    else reportWake(state, detail);
  }
  const stop = () => { stopInput(); output.stop(); };
  const consent = (request: VoiceConsent): boolean | Promise<boolean> => {
    if (disposed) throw new Error("Voice adapter is disposed");
    if (consentMode === "auto" || !options.consent) return true;
    const grantKey = `${request.purpose}:${request.engine}`;
    if (consentMode === "session" && sessionGrants.has(grantKey)) return true;
    const op = operation;
    const decision = options.consent(Object.freeze(request));
    if (decision === true) {
      if (consentMode === "session" && op === operation && !disposed) sessionGrants.add(grantKey);
      return true;
    }
    if (decision === false) return false;
    return Promise.resolve(decision).then(ok => {
      if (ok === true && consentMode === "session" && op === operation && !disposed) sessionGrants.add(grantKey);
      return ok === true;
    });
  };
  const begin = (kind: InputSession["kind"]) => {
    stop();
    if (disposed) throw new Error("Voice adapter is disposed");
    const session: InputSession = { kind, epoch: operation, abort: new AbortController(), released: false };
    input = session;
    return session;
  };
  const acquire = async (session: InputSession) => {
    if (session.lease) return current(session);
    if (draining.size) {
      await drain();
      if (!current(session)) return false;
    }
    const lease = await acquireMicrophoneSession({ signal: session.abort.signal, wake: session.kind !== "capture",
      onStop: reason => { if (input === session) stopInput("paused", reason); } });
    if (!current(session) || session.released) { lease.release(); return false; }
    session.lease = lease;
    return true;
  };
  const getWhistleResources = async (signal: AbortSignal) => {
    if (!whistleResources) whistleResources = await loadSpeechResources(runtime, signal);
    if (signal.aborted) throw new DOMException("Voice preparation cancelled", "AbortError");
    return whistleResources;
  };
  const getTinyAsrResources = async (langTag: string, signal?: AbortSignal) => {
    const key = langTag.toLowerCase();
    const cached = tinyAsrResourcesCache.get(key);
    if (cached) return cached;
    const loaded = await loadTinyAsrResources(runtime, langTag, voiceConfig, signal);
    if (signal?.aborted) throw new DOMException("Voice preparation cancelled", "AbortError");
    tinyAsrResourcesCache.set(key, loaded);
    return loaded;
  };
  const captureHandlers: CaptureHandlers = {
    // The public adapter already obtained a fresh explicit decision.
    onConsent: async () => !disposed,
    onInterim(message) {
      if (disposed || (!input && !preparation)) return;
      if (!message && captureStatus.state === "error") return;
      reportCapture(capture?.listening ? "recording" : message ? "working" : "idle", message);
    },
    onPartial: options.partial ? partial => { if (!disposed) try { options.partial?.(partial); } catch { /* ignore */ } } : undefined,
    onFinal(text) {
      const session = input;
      if (!session || session.kind !== "capture" || !current(session)) return;
      deliver(text);
      if (input === session) end(session);
      reportCapture("idle", "Text is ready to review.");
    },
    onState(active) {
      if (!active && input?.kind === "capture") release(input);
      reportCapture(active ? "recording" : "idle");
    },
    onError(message) {
      if (input?.kind === "capture") end(input);
      reportCapture("error", message);
    },
    onLevel: options.level ? level => { if (!disposed) try { options.level?.(level); } catch { /* ignore */ } } : undefined,
  };
  const prepareCapture = async (signal: AbortSignal) => {
    const backend = activeAsrBackend();
    if (capture && captureBackend !== backend) {
      capture.dispose();
      capture = null;
      captureBackend = null;
    }
    if (!capture) {
      const workerUrl = runtime.assetUrl("voice-worker.js");
      const pinned = backend === "tinyasr"
        ? (await getTinyAsrResources(language(), signal)).wasm_sha256
        : (await getWhistleResources(signal)).sha256;
      if (disposed || signal.aborted) throw new DOMException("Voice preparation cancelled", "AbortError");
      captureBackend = backend;
      capture = new SpeechCapture(captureHandlers, {
        language,
        worker: getSharedSpeechWorker(workerUrl, pinned, backend),
        workletUrl: runtime.assetUrl("voice-pcm-worklet.js"),
        ...(backend === "tinyasr" ? { loadTinyAsr: getTinyAsrResources, getContext: () => voiceConfig?.context } : { speech: whistleResources }),
      });
    }
    const selected = capture;
    await selected.prepare();
    if (disposed || signal.aborted) throw new DOMException("Voice preparation cancelled", "AbortError");
    return selected;
  };
  const captureDisclosure = (): VoiceConsent => {
    const lang = language();
    const backend = activeAsrBackend(lang);
    if (backend === "tinyasr") {
      const packInfo = resolveTinyAsrPack(lang, voiceConfig);
      const bytes = tinyAsrDownloadBytes(packInfo?.pack);
      return {
        purpose: "transcription",
        engine: "telegram-tinyasr",
        description: `Prepare ${bytes.toLocaleString("en-US")} bytes of verified TinyASR speech assets${packInfo ? ` (${packInfo.pack.name})` : ""} and record locally. Audio is transcribed on this device and never uploaded.`,
        language: lang,
        downloadBytes: bytes,
        maxSessionMs: 120_000,
      };
    }
    return {
      purpose: "transcription",
      engine: "cactus-whistle",
      description: `Prepare ${SPEECH_DOWNLOAD_BYTES.toLocaleString("en-US")} bytes of verified Whistle speech assets and record at most 30 seconds. Audio is transcribed on this device and never uploaded.`,
      language: lang,
      downloadBytes: SPEECH_DOWNLOAD_BYTES,
      maxSessionMs: 30_000,
    };
  };
  /** Record one utterance. `lease` comes with the live stream of an interruption. */
  async function startCapture(captureOpts?: Parameters<VoiceAdapter["startCapture"]>[0], lease?: MicrophoneSession | null): Promise<void> {
    const handoff = captureOpts?.stream ?? null;
    let streamHandedOff = false;
    const preservedBargeIn = bargeInCaptureActive && Boolean(captureOpts?.seedPcm?.length || handoff);
    const stopHandoff = () => { if (!streamHandedOff) handoff?.getTracks().forEach(t => t.stop()); };
    let session: InputSession;
    try { session = begin("capture"); }
    catch (error) { stopHandoff(); lease?.release(); throw error; }
    session.lease = lease ?? undefined;
    handedOver = handoff;
    // The lease goes back when the session ends, so the stream has to be closed by then.
    session.abort.signal.addEventListener("abort", stopHandoff, { once: true });
    if (preservedBargeIn) bargeInCaptureActive = true;
    try {
      if (await consent(captureDisclosure()) !== true || !current(session)) { if (input === session) end(session); return; }
      const lang = language();
      const backend = activeAsrBackend(lang);
      if (backend === "whistle" && !SPEECH_LANGUAGES.includes((lang.split("-")[0] ?? "").toLowerCase())) {
        throw new Error("Choose a supported speech language or type instead.");
      }
      if (backend === "tinyasr" && !resolveTinyAsrPack(lang, voiceConfig)) {
        throw new Error(`Choose a supported speech language for TinyASR or switch to Whistle/typed input.`);
      }
      reportCapture("working", handoff ? "Listening to your interruption…" : "Preparing verified local transcription. Microphone is off.");
      const selected = await prepareCapture(session.abort.signal);
      if (!current(session)) return;
      if (!await acquire(session)) return;
      userSpokeInSession = true;
      streamHandedOff = true;
      await selected.start(captureOpts);
      if (input === session && !selected.listening) end(session);
    } catch (error) {
      if (input === session) { end(session); capture?.cancel(); reportCapture("error", messageOf(error)); }
    } finally {
      stopHandoff();
      if (handedOver === handoff) handedOver = null;
    }
  }
  const offSensors = runtime.on("sensors_stopped", () => { userSpokeInSession = false; sessionGrants.clear(); stopInput("paused", "Microphone stopped with Stop sensors. Tap Start to listen again."); output.stop(); });
  const visibility = () => { if (document.visibilityState !== "visible") { stopInput("paused", "Microphone stopped because the page is hidden. Tap Start to listen again."); output.stop(); } };
  const pagehide = () => { stopInput("paused", "Microphone stopped because you left the page."); output.stop(); };
  document.addEventListener("visibilitychange", visibility);
  document.addEventListener("freeze", pagehide);
  window.addEventListener("pagehide", pagehide);
  const adapter: VoiceAdapter = {
    get consentMode() { return consentMode; },
    get outputStatus() {
      const { enabled, engine, ...status } = output.status;
      return { engine: engine ?? (enabled ? "neural" as const : "browser" as const), ...status };
    },
    get muted() { return !preferences.get().audio; },
    get speaking() { return output.speaking; },
    get listening() { return livekit.running || local.running || wake.running || !!capture?.listening; },
    get capturing() { return input?.kind === "capture"; },
    get microphoneActive() { return microphoneOn(); },
    get wakeStatus() { return { ...wakeStatus }; },
    get captureStatus() { return { ...captureStatus }; },
    get settings() {
      const { language: lang, wakePhrase, wakeMode, wakeModel, asrEngine } = preferences.get();
      return {
        language: lang || voiceConfig?.defaultLanguage || navigator.language || "en-US",
        wakePhrase,
        wakeMode,
        wakeModel: wakeModel ?? voiceConfig?.wake?.defaultModel ?? "hey_jarvis",
        asrEngine: asrEngine ?? voiceConfig?.asr ?? "auto",
      };
    },
    async enableOutput(engine: VoiceOutputEngine = "browser") {
      const epoch = operation;
      const description = engine === "neural"
        ? "Download an optional neural voice (about 65 MB) and speak on this device."
        : engine === "fast"
          ? "Download a fast CPU voice (Atlas TTS, about 9.5 MB) and speak on this device."
          : "Speak using this device's browser voice.";
      if (await consent({ purpose: "output", engine, description }) !== true || disposed || epoch !== operation) return false;
      preferences.update({ audio: true, voice: engine });
      if (engine !== "browser") await output.enable(engine);
      return true;
    },
    mute() { preferences.update({ audio: false }); output.stop(); },
    speak(text: string) {
      if (disposed || !preferences.get().audio || !text.trim()) return;
      // When barge-in is off (or wake isn't LiveKit), stop active input BEFORE output is queued.
      if (bargeInMode === "off" || !livekit.running) {
        stopInput("paused", "Microphone stopped for speech playback. Tap Start to listen again.");
      }
      output.speak(text);
    },
    beginSpeechStream(): SpeechOutputStream | null {
      if (disposed || !preferences.get().audio) return null;
      if (bargeInMode === "off" || !livekit.running) {
        if (input || preparation) stopInput("paused", "Microphone stopped for speech playback. Tap Start to listen again.");
      }
      return output.beginStream();
    },
    interruptOutput(reason: "user_speech" | "wake" | "user_stop" = "user_stop") {
      bargeInMonitor.stop();
      emitInterrupt(reason);
    },
    stop,
    stopWake() { if ((input && input.kind !== "capture") || livekit.running || local.running || wake.running) stopInput(); },
    language(tag: string) { stop(); preferences.update({ language: tag }); },
    setAsrEngine(engine: AsrEngineId) {
      if (engine === preferredAsrEngine()) return;
      stop();
      preferences.update({ asrEngine: engine });
      // Free the other engine's model; the same backend keeps its loaded one.
      if (capture && captureBackend !== activeAsrBackend()) { capture.dispose(); capture = null; captureBackend = null; }
    },
    setBargeIn(mode: BargeInMode) {
      bargeInMode = mode;
      if (mode === "off") bargeInMonitor.stop();
    },
    async prepareCapture() {
      // Allocate ownership before consent. A second preparation or any input
      // start invalidates the first, including an unanswered consent callback.
      stopInput();
      if (disposed) throw new Error("Voice adapter is disposed");
      const epoch = operation;
      const pending = preparation = new AbortController();
      try {
        if (await consent(captureDisclosure()) !== true || disposed || epoch !== operation || pending.signal.aborted) return;
        reportCapture("working", "Preparing verified local transcription. Microphone is off.");
        await prepareCapture(pending.signal);
        if (preparation === pending && !pending.signal.aborted) reportCapture("idle", "Local speech is ready. Microphone is off.");
      } catch (error) {
        if (preparation === pending && !pending.signal.aborted) reportCapture("error", messageOf(error));
        throw error;
      }
      finally { if (preparation === pending) preparation = null; }
    },
    startCapture: captureOpts => startCapture(captureOpts),
    finishCapture() {
      if (capture?.busy) capture.stop();
      else if (input?.kind === "capture") stopInput();
    },
    cancelCapture() { if (input?.kind === "capture" || preparation) stopInput(); },
    async startWake(settings: StartWakeSettings) {
      // Snapshot before consent. A caller cannot change local consent to a cloud
      // recognizer by mutating its options while a decision is pending.
      const requested = {
        phrase: settings.phrase,
        mode: settings.mode,
        modelId: settings.modelId ?? preferences.get().wakeModel ?? voiceConfig?.wake?.defaultModel ?? "hey_jarvis",
        customModel: settings.customModel,
        threshold: settings.threshold,
        lang: language(),
      };
      const session = begin(requested.mode);
      try {
        const isLiveKit = requested.mode === "wakeword";
        const isAsrModel = requested.mode === "model";
        const asrBackend = activeAsrBackend(requested.lang);

        let phrase = requested.phrase;
        let resolvedModelId: string | null = null;
        let wakeDownloadBytes = SPEECH_DOWNLOAD_BYTES;
        if (isLiveKit) {
          const catalog = listWakeWordModels(voiceConfig);
          const matchedModel = requested.customModel ?? catalog.find(
            m => m.id.toLowerCase() === requested.modelId.toLowerCase() || m.phrase.toLowerCase() === requested.phrase.toLowerCase(),
          );
          if (!matchedModel) {
            throw new Error(`Unknown LiveKit WakeWord 2 model "${requested.modelId}". Choose a phrase from the menu or select Custom phrase.`);
          }
          resolvedModelId = matchedModel.id;
          phrase = matchedModel.phrase;
          wakeDownloadBytes = WAKEWORD_ENGINE_BYTES + (matchedModel.size ?? UNDISCLOSED_WAKE_MODEL_BYTES);
          preferences.update({ wakePhrase: phrase, wakeMode: "wakeword", wakeModel: resolvedModelId });
        } else {
          preferences.update({ wakePhrase: requested.phrase, wakeMode: requested.mode });
          phrase = preferences.get().wakePhrase;
          if (isAsrModel && asrBackend === "tinyasr") {
            const packInfo = resolveTinyAsrPack(requested.lang, voiceConfig);
            if (!packInfo) throw new Error("Choose a supported language for on-device TinyASR wake phrases or switch to Whistle/typed input.");
            wakeDownloadBytes = tinyAsrDownloadBytes(packInfo.pack);
          } else if (isAsrModel && !SPEECH_LANGUAGES.includes((requested.lang.split("-")[0] ?? "").toLowerCase())) {
            throw new Error("On-device Whistle wake phrases support English, German, French, Spanish, Italian, Dutch and Polish. Choose a supported language or type.");
          }
        }

        wakeStatus = { state: "starting", message: "Review microphone consent.", phrase, mode: requested.mode, modelId: resolvedModelId };

        const engineName = isLiveKit
          ? "livekit-wakeword-v2"
          : isAsrModel
            ? (asrBackend === "tinyasr" ? "telegram-tinyasr" : "cactus-whistle")
            : requested.mode;

        const decision = consent({
          purpose: "wake",
          engine: engineName,
          phrase,
          language: requested.lang,
          ...((isLiveKit || isAsrModel) ? { downloadBytes: wakeDownloadBytes } : {}),
          maxSessionMs: 300_000,
          description: isLiveKit
            ? `Listen for “${phrase}” using LiveKit WakeWord 2 on this device (${wakeDownloadBytes.toLocaleString("en-US")} bytes verified ONNX WASM + model). Ambient audio stays on this device; speech transcription runs only after your wake phrase is detected. Visible page only, at most five minutes.`
            : isAsrModel
              ? `Listen for “${phrase}” in ${requested.lang} on this device (${asrBackend === "tinyasr" ? "TinyASR" : "Whistle"}, ${wakeDownloadBytes.toLocaleString("en-US")} bytes verified). Ambient audio is never uploaded. Listening stops when hidden or after five minutes.`
              : requested.mode === "local"
                ? `Listen for “${phrase}” using this browser's installed on-device ${requested.lang} recognition. No cloud fallback. Visible page only, at most five minutes.`
                : `Listen for “${phrase}” while this page is visible, at most five minutes. Browser recognition may send ALL microphone audio, including ambient speech, to its provider.`,
        });
        // Synchronous decisions preserve Safari/iOS activation before any await.
        if (decision === true && isLiveKit) livekit.unlock();
        else if (decision === true && isAsrModel) local.unlock();
        const accepted = await decision;
        if (accepted !== true || !current(session)) {
          if (input === session) { livekit.stop(); local.stop(); end(session); reportWake("off", "Wake listening was not enabled."); }
          return false;
        }
        if (decision !== true) {
          if (isLiveKit) livekit.unlock();
          else if (isAsrModel) local.unlock();
        }
        reportWake("starting", "Checking foreground microphone availability…");
        if (!await acquire(session)) return false;

        let started: boolean;
        const workerUrl = runtime.assetUrl("voice-worker.js");
        const workletUrl = runtime.assetUrl("voice-pcm-worklet.js");
        if (isLiveKit) {
          const wakeword = await loadWakeWordResources(runtime, resolvedModelId!, voiceConfig, requested.customModel, session.abort.signal);
          if (!current(session)) return false;
          const wakeWorkerUrl = runtime.assetUrl("voice-wakeword-worker.js");
          if (asrBackend === "tinyasr") {
            const tiny = await getTinyAsrResources(requested.lang, session.abort.signal);
            if (!current(session)) return false;
            started = await livekit.start({
              wakeword,
              wakeWorkerUrl,
              workletUrl,
              lang: tiny.pack.language,
              asrBackend: "tinyasr",
              sharedAsrWorker: getSharedSpeechWorker(workerUrl, tiny.wasm_sha256, "tinyasr"),
              tinyAsrResources: tiny,
              context: voiceConfig?.context,
              thresholdOverride: requested.threshold,
            });
          } else {
            const speech = await getWhistleResources(session.abort.signal);
            if (!current(session)) return false;
            started = await livekit.start({
              wakeword,
              wakeWorkerUrl,
              workletUrl,
              lang: (requested.lang.split("-")[0] ?? "en").toLowerCase(),
              asrBackend: "whistle",
              sharedAsrWorker: getSharedSpeechWorker(workerUrl, speech.sha256, "whistle"),
              whistleResources: speech,
              thresholdOverride: requested.threshold,
            });
          }
        } else if (isAsrModel) {
          if (asrBackend === "tinyasr") {
            const tiny = await getTinyAsrResources(requested.lang, session.abort.signal);
            if (!current(session)) return false;
            started = await local.start({
              phrase,
              lang: tiny.pack.language,
              tinyAsr: tiny,
              context: voiceConfig?.context,
              workletUrl,
              sharedWorker: getSharedSpeechWorker(workerUrl, tiny.wasm_sha256, "tinyasr"),
            });
          } else {
            const speech = await getWhistleResources(session.abort.signal);
            if (!current(session)) return false;
            started = await local.start({
              phrase,
              lang: requested.lang,
              speech,
              workletUrl,
              sharedWorker: getSharedSpeechWorker(workerUrl, speech.sha256, "whistle"),
            });
          }
        } else {
          if (requested.mode === "local" && await WakeWordCapture.localAvailability(requested.lang) !== "available") {
            throw new Error("The browser's on-device language pack is not installed or unavailable. Install it explicitly, choose on-device wake word, or type.");
          }
          if (!current(session)) return false;
          started = wake.start({ phrase, mode: requested.mode, lang: requested.lang });
        }
        if (!started && input === session) end(session);
        if (started && current(session)) userSpokeInSession = true;
        return started && current(session);
      } catch (error) {
        if (input === session) { input = null; livekit.stop(); local.stop(); wake.stop(); session.abort.abort(); release(session); reportWake("error", messageOf(error)); }
        return false;
      }
    },
    localAvailability: () => WakeWordCapture.localAvailability(language()),
    async installLocalLanguage() {
      const epoch = operation, lang = language();
      if (await consent({ purpose: "wake", engine: "local", language: lang, description: "Install the browser language pack for on-device speech recognition. This does not start a microphone." }) !== true || disposed || epoch !== operation) return false;
      return WakeWordCapture.installLocal(lang);
    },
    revokeConsent() { userSpokeInSession = false; sessionGrants.clear(); stop(); },
    dispose() {
      if (disposed) return;
      userSpokeInSession = false;
      sessionGrants.clear();
      stop(); disposed = true; bargeInMonitor.stop(); capture?.dispose(); output.dispose(); preferences.dispose(); offSensors();
      document.removeEventListener("visibilitychange", visibility); document.removeEventListener("freeze", pagehide); window.removeEventListener("pagehide", pagehide);
    },
  };
  if (options.autoOutput && consentMode === "auto") {
    const engine: VoiceOutputEngine = options.autoOutput === "neural" || options.autoOutput === "fast" ? options.autoOutput : "browser";
    preferences.update({ audio: true, voice: engine });
    if (engine !== "browser") void output.enable(engine).catch(() => {});
  }
  return adapter;
}
