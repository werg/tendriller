// Optional core voice, with authored controls and an editable transcript draft.
// This helper never writes application state or executes a command.
/** @typedef {{ purpose: 'output' | 'transcription' | 'wake', engine: string, description: string, phrase?: string, language?: string, downloadBytes?: number, maxSessionMs?: number }} VoiceConsentRequest */
/** @typedef {{ kind: 'output' | 'capture' | 'wake', state: string, message?: string, microphone?: boolean, speaking?: boolean, completed?: boolean }} VoiceStatus */
/** @typedef {'idle' | 'preparing' | 'recording' | 'transcribing' | 'draft' | 'error' | 'closed'} VoicePhase */
/** @typedef {{ phase: VoicePhase, error: string | null, detail: VoiceStatus | null, listening: boolean, microphoneActive: boolean, speaking: boolean, muted: boolean }} VoiceSnapshot */
/**
 * The runtime voice adapter (`createVoice`), as far as these controls drive it.
 * @typedef {object} VoiceAdapter
 * @property {boolean} listening
 * @property {boolean} microphoneActive
 * @property {boolean} speaking
 * @property {boolean} muted
 * @property {() => void} stop
 * @property {() => Promise<unknown>} prepareCapture
 * @property {(tag: string) => unknown} language
 * @property {() => Promise<unknown>} startCapture
 * @property {() => unknown} finishCapture
 * @property {() => void} revokeConsent
 * @property {(engine: 'browser' | 'neural') => Promise<unknown>} enableOutput
 * @property {(text: string) => unknown} speak
 * @property {() => void} mute
 * @property {() => void} dispose
 */

const cancelled = () => new DOMException('Voice input cancelled.', 'AbortError');
function fromGesture(/** @type {{ readonly isTrusted?: boolean } | null | undefined} */ event) {
  if (event?.isTrusted !== true) throw Error('Start voice from a deliberate button or keyboard action.');
}
/**
 * @template T
 * @param {T | PromiseLike<T>} task
 * @param {AbortSignal} signal
 * @returns {Promise<T>}
 */
function abortable(task, signal) {
  return new Promise((resolve, reject) => {
    const finish = /** @type {<V>(callback: (value: V) => void, value: V) => void} */ ((callback, value) => { signal.removeEventListener('abort', abort); callback(value); });
    const abort = () => finish(reject, signal.reason ?? cancelled());
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(task).then(value => finish(resolve, value), error => finish(reject, error));
    if (signal.aborted) abort();
  });
}

/**
 * loadVoice defaults to the publication-pinned optional runtime. Bundled pages
 * may instead pass () => import('@tendriller/runtime/voice'). Neither path uses
 * the types-only @tendriller/core/voice entry.
 * onDraft receives a candidate; let the person edit/review it before a command.
 * @param {{
 *   runtime: Window['tendril'],
 *   consent?: (request: VoiceConsentRequest) => boolean | Promise<boolean>,
 *   consentMode?: 'auto' | 'session' | 'prompt',
 *   onDraft?: (draft: { text: string, context: unknown, attemptId: string }) => unknown,
 *   onStatus?: (snapshot: VoiceSnapshot) => unknown,
 *   loadVoice?: () => Promise<import('@tendriller/core/voice').VoiceModule>,
 * }} options
 */
export function createVoiceController({ runtime, consent, consentMode = consent ? 'session' : 'auto', onDraft, onStatus = () => {},
  loadVoice = () => (typeof runtime.loadVoice === 'function' ? runtime.loadVoice() : import(runtime.assetUrl('voice.mjs'))) }) {
  if (typeof onDraft !== 'function') throw Error('Supply a transcript draft callback.');
  if (consentMode !== 'auto' && typeof consent !== 'function') throw Error('Supply a voice consent callback or use consentMode: "auto".');
  /** @type {VoiceAdapter | null} */ let voice = null;
  /** @type {Promise<import('@tendriller/core/voice').VoiceModule> | null} */ let loading = null;
  /** @type {AbortController | null} */ let owner = null;
  /** @type {{ id: string, context: unknown, signal: AbortSignal } | null} */ let attempt = null;
  let phase = /** @type {VoicePhase} */ ('idle'), disposed = false;
  /** @type {string | null} */ let error = null;
  /** @type {VoiceStatus | null} */ let detail = null;
  /** @returns {VoiceSnapshot} */
  const snapshot = () => ({ phase, error, detail: detail && { ...detail }, listening: voice?.listening ?? false,
    microphoneActive: voice?.microphoneActive ?? false,
    speaking: voice?.speaking ?? false, muted: voice?.muted ?? true });
  const notify = () => onStatus(snapshot());
  const usable = () => {
    if (disposed) throw Error('Voice controls are closed.');
    if (document.visibilityState !== 'visible') throw Error('Open this page before starting voice input.');
  };
  const cancel = () => {
    if (disposed) return;
    attempt = null; owner?.abort(cancelled()); owner = null;
    voice?.stop(); phase = 'idle'; error = null; detail = null; notify();
  };
  const visible = () => { if (document.visibilityState !== 'visible') cancel(); };
  const offStop = runtime.on('sensors_stopped', cancel);
  document.addEventListener('visibilitychange', visible); window.addEventListener('pagehide', cancel);
  const getVoice = async (/** @type {AbortSignal} */ signal) => {
    signal.throwIfAborted();
    if (!voice) {
      loading ??= Promise.resolve().then(loadVoice).catch(failure => { loading = null; throw failure; });
      const module = await abortable(loading, signal);
      signal.throwIfAborted();
      if (!voice) voice = module.createVoice(runtime, {
        consentMode,
        consent,
        transcript(/** @type {string} */ text) {
          // Core invalidates old capture results. Keep application context
          // separate as well: finishing capture never reads a mutable form.
          const current = attempt;
          if (disposed || !current || current.signal.aborted || document.visibilityState !== 'visible') return;
          attempt = null; phase = 'draft'; error = null; notify();
          if (disposed || current.signal.aborted || document.visibilityState !== 'visible') return;
          onDraft({ text, context: structuredClone(current.context), attemptId: current.id });
        },
        status(/** @type {VoiceStatus} */ status) {
          if (disposed) return;
          detail = { ...status };
          if (status.kind === 'capture' && status.state === 'error' && attempt) { phase = 'error'; error = status.message ?? null; attempt = null; }
          notify();
        },
      });
    }
    return /** @type {VoiceAdapter} */ (voice);
  };
  const begin = (/** @type {{ readonly isTrusted?: boolean } | null | undefined} */ event) => {
    usable(); fromGesture(event); cancel();
    owner = new AbortController(); return owner;
  };
  const failed = (/** @type {unknown} */ failure, /** @type {AbortController} */ current) => {
    if (!disposed && owner === current && !current.signal.aborted) {
      attempt = null; phase = 'error'; error = /** @type {Error} */ (failure).message; notify();
    }
    throw failure;
  };
  notify();
  return {
    snapshot,
    async prepare(/** @type {{ readonly isTrusted?: boolean }} */ event) {
      const current = begin(event); phase = 'preparing'; notify();
      try {
        const adapter = await getVoice(current.signal);
        await abortable(adapter.prepareCapture(), current.signal); current.signal.throwIfAborted();
        phase = 'idle'; notify();
      } catch (failure) { failed(failure, current); }
    },
    /**
     * @param {{ readonly isTrusted?: boolean }} event
     * @param {{ context?: unknown, language?: string }} [options]
     */
    async start(event, { context, language } = {}) {
      if (context === undefined) throw Error('Capture the task context before starting asynchronous voice input.');
      const captured = structuredClone(context), current = begin(event);
      attempt = { id: crypto.randomUUID(), context: captured, signal: current.signal };
      phase = 'preparing'; notify();
      try {
        const adapter = await getVoice(current.signal);
        current.signal.throwIfAborted();
        // The optional tag is captured with this attempt before loading/consent.
        // The adapter owns validation, persistence and saved/device defaults.
        if (language !== undefined) adapter.language(language);
        current.signal.throwIfAborted();
        await abortable(adapter.startCapture(), current.signal); current.signal.throwIfAborted();
        if (attempt) { phase = adapter.listening ? 'recording' : 'error'; if (!adapter.listening) error = 'Recording did not start. You can type instead.'; notify(); }
      } catch (failure) { failed(failure, current); }
    },
    finish() {
      usable();
      if (!attempt || phase !== 'recording') return;
      phase = 'transcribing'; /** @type {VoiceAdapter} */ (voice).finishCapture(); notify(); // recording implies an adapter
    },
    cancel,
    revokeConsent() { cancel(); voice?.revokeConsent(); },
    stopAll() { cancel(); return runtime.sensors.stopAll(); },
    async enableOutput(/** @type {{ readonly isTrusted?: boolean }} */ event, /** @type {'browser' | 'neural'} */ engine = 'browser') {
      const current = begin(event);
      try {
        const adapter = await getVoice(current.signal);
        const enabled = await abortable(adapter.enableOutput(engine), current.signal); current.signal.throwIfAborted(); notify(); return enabled;
      } catch (failure) { failed(failure, current); }
    },
    speak(/** @type {string} */ text) { usable(); voice?.speak(text); },
    mute() { voice?.mute(); notify(); },
    dispose() {
      if (disposed) return;
      cancel(); disposed = true; voice?.dispose(); phase = 'closed';
      offStop(); document.removeEventListener('visibilitychange', visible); window.removeEventListener('pagehide', cancel);
      notify();
    },
  };
}
