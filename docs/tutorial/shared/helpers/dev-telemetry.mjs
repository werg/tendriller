// Ephemeral page-to-agent error & health telemetry over authenticated live signals.
// Writes zero durable Chronolog records: diagnostics stream live when connected
// (inspectable via `tendril --page <slug> logs`) and drop cleanly when offline.

/**
 * The part of a page session telemetry uses.
 * @typedef {object} TelemetrySession
 * @property {{ send: (topic: string, payload: unknown, options?: { ttlMs?: number }) => Promise<unknown>, subscribe: (query: { topics: string[], signal?: AbortSignal }) => AsyncIterable<{ authorId: string, topic: string, payload: unknown }> } | null} [signals]
 * @property {{ online?: boolean, connectedPeers?: number, phase?: string } | null} [status]
 * @property {(listener: (status: { connectedPeers?: number, phase?: string, connectionRevision?: unknown }) => void) => (() => void) | undefined} [onStatus]
 * @property {AbortSignal} [signal]
 */
/** @typedef {{ authorId: string, receivedAt: number, topic: string, payload: unknown }} TelemetryRecord */

const DEFAULT_TOPIC = 'dev/telemetry';
const DEFAULT_MAX_PER_MINUTE = 30;
const MAX_MESSAGE = 600;

/** @param {unknown} text */
function redact(text, limit = MAX_MESSAGE) {
  const value = String(text ?? '')
    .replace(/([?&](?:token|code|secret|key|auth|session|sig|password)=)[^&#\s]+/gi, '$1[redacted]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[redacted]');
  return value.length > limit ? value.slice(0, limit - 1) + '…' : value;
}

/** @param {Window['tendril'] | null | undefined} runtime */
function pageMeta(runtime) {
  const identity = runtime?.identity ?? null;
  const viewport = typeof window !== 'undefined'
    ? { width: window.innerWidth, height: window.innerHeight }
    : null;
  return {
    page: identity?.page ?? null,
    version: identity?.version ?? null,
    publication: identity?.publication ?? null,
    documentPath: identity?.documentPath ?? null,
    viewport,
  };
}

/**
 * Browser side: streams boot/runtime errors, optional console.error calls, and
 * transport/connectivity transitions over ephemeral live signals.
 * @param {object} [options]
 * @param {TelemetrySession} [options.session] Required.
 * @param {Window['tendril'] | null} [options.runtime]
 * @param {string} [options.topic]
 * @param {boolean} [options.captureConsoleError]
 * @param {number} [options.maxPerMinute]
 * @returns {Readonly<{ sendSnapshot: () => void, close: () => void }>}
 */
export function mountDevTelemetry({
  session,
  runtime = typeof window !== 'undefined' ? window.tendril : null,
  topic = DEFAULT_TOPIC,
  captureConsoleError = true,
  maxPerMinute = DEFAULT_MAX_PER_MINUTE,
} = {}) {
  if (!session?.signals) throw new TypeError('mountDevTelemetry requires a session with signals');

  let closed = false;
  /** @type {Set<unknown>} */
  const sentIds = new Set();
  /** @type {Set<unknown>} */
  const pendingIds = new Set();
  /** @type {number[]} */
  const windowStamps = [];
  let lastLinkKey = '';

  const allowSend = () => {
    const now = Date.now();
    while (windowStamps.length && now - windowStamps[0] > 60_000) windowStamps.shift();
    if (windowStamps.length >= maxPerMinute) return false;
    windowStamps.push(now);
    return true;
  };

  const connected = () => {
    return session.status?.online === true || (session.status?.connectedPeers ?? 0) > 0;
  };

  const emit = async (/** @type {{ kind: string, at?: number, [field: string]: unknown }} */ payload) => {
    if (closed || !connected() || !allowSend()) return false;
    try {
      await /** @type {NonNullable<TelemetrySession['signals']>} */ (session.signals).send(topic, {
        ...payload,
        ...pageMeta(runtime),
        at: payload.at ?? Date.now(),
      }, { ttlMs: 30_000 });
      return true;
    } catch { return false; /* Diagnostics must never throw into application code. */ }
  };

  const emitErrorEntry = (/** @type {{ id?: unknown } | null | undefined} */ entry) => {
    if (!entry || sentIds.has(entry.id) || pendingIds.has(entry.id)) return;
    pendingIds.add(entry.id);
    void emit({ kind: 'error', entry }).then(sent => {
      pendingIds.delete(entry.id);
      if (!sent) return; // Keep offline, rate-limited and failed sends eligible for the next flush.
      sentIds.add(entry.id);
      if (sentIds.size > 200) sentIds.delete(sentIds.values().next().value);
    });
  };

  const flushBuffered = () => {
    const entries = runtime?.errors?.list?.() ?? [];
    for (const entry of entries) emitErrorEntry(entry);
  };

  const sendSnapshot = () => {
    const status = session.status ?? null;
    emit({
      kind: 'health',
      connectedPeers: status?.connectedPeers ?? 0,
      phase: status?.phase ?? null,
      errorCount: (runtime?.errors?.list?.() ?? []).length,
    });
  };

  const offErrors = runtime?.errors?.on?.(entry => emitErrorEntry(entry)) ?? (() => {});
  const offParticipation = session.onStatus?.(status => {
    const peers=status.connectedPeers??0,linkKey=JSON.stringify([status.phase,peers,status.connectionRevision]);
    if(peers>0)flushBuffered();
    if(linkKey!==lastLinkKey){lastLinkKey=linkKey;if(peers>0)sendSnapshot();}
  })??(()=>{});

  let restoreConsole = null;
  if (captureConsoleError && typeof console !== 'undefined' && typeof console.error === 'function') {
    const original = console.error;
    console.error = (...args) => {
      original.apply(console, args);
      const message = redact(args.map(arg => {
        if (arg instanceof Error) return arg.stack || arg.message;
        if (typeof arg === 'string') return arg;
        try { return JSON.stringify(arg); } catch { return String(arg); }
      }).join(' '));
      emit({ kind: 'console_error', message, at: Date.now() });
    };
    restoreConsole = () => { console.error = original; };
  }

  const close = () => {
    if (closed) return;
    closed = true;
    offErrors();
    offParticipation();
    restoreConsole?.();
    offLocalClose?.();
  };
  // A device whose local data was removed reports nothing more.
  /** @type {(() => void) | undefined} */
  let offLocalClose;
  try { offLocalClose = runtime?.local?.onClose?.(close); } catch { /* No page runtime. */ }

  if (!closed && connected()) {
    flushBuffered();
    sendSnapshot();
  }

  return Object.freeze({ sendSnapshot, close });
}

/**
 * Native side: subscribes to browser dev telemetry signals and keeps a bounded
 * in-memory ring buffer + per-device health map (zero durable writes).
 * @param {TelemetrySession} session
 * @param {{ topic?: string, maxEntries?: number, onEvent?: (record: TelemetryRecord) => unknown, signal?: AbortSignal }} [options]
 */
export function collectDevTelemetry(session, {
  topic = DEFAULT_TOPIC,
  maxEntries = 100,
  onEvent,
  signal,
} = {}) {
  if (!session?.signals) throw new TypeError('collectDevTelemetry requires a session with signals');
  const stop = new AbortController();
  const lifetime = signal ? AbortSignal.any([stop.signal, signal, session.signal].filter(value => !!value))
    : AbortSignal.any([stop.signal, session.signal].filter(value => !!value));
  /** @type {TelemetryRecord[]} */
  const buffer = [];
  /** @type {Map<string, TelemetryRecord>} */
  const byDevice = new Map();

  const task = (async () => {
    try {
      for await (const frame of /** @type {NonNullable<TelemetrySession['signals']>} */ (session.signals).subscribe({ topics: [topic], signal: lifetime })) {
        const record = {
          authorId: frame.authorId,
          receivedAt: Date.now(),
          topic: frame.topic,
          payload: frame.payload,
        };
        if (/** @type {{ kind?: unknown } | null | undefined} */ (frame.payload)?.kind === 'health') {
          byDevice.set(frame.authorId, record);
        }
        buffer.push(record);
        if (buffer.length > maxEntries) buffer.splice(0, buffer.length - maxEntries);
        try { onEvent?.(record); } catch { /* Callback errors must not abort telemetry loop. */ }
      }
    } catch {
      /* Shutdown / abort ends telemetry collection cleanly. */
    }
  })();

  return Object.freeze({
    entries: () => buffer.slice(),
    health: () => Object.fromEntries(byDevice.entries()),
    done: task,
    close() { stop.abort(); },
  });
}
