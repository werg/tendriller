// Ephemeral page-to-agent error & health telemetry over authenticated live signals.
// Writes zero durable Chronolog records: diagnostics stream live when connected
// (inspectable via `tendril --page <slug> logs`) and drop cleanly when offline.

export interface TelemetrySignalFrame {
  authorId: string;
  topic: string;
  payload: unknown;
}

export interface TelemetrySignals {
  send: (topic: string, payload: unknown, options?: { ttlMs?: number }) => Promise<unknown>;
  subscribe: (query: { topics: string[]; signal?: AbortSignal }) => AsyncIterable<TelemetrySignalFrame>;
}

export interface TelemetryStatus {
  online?: boolean;
  connectedPeers?: number;
  phase?: string;
  connectionRevision?: unknown;
}

/**
 * The part of a page session telemetry uses.
 */
export interface TelemetrySession {
  signals?: TelemetrySignals | null;
  status?: TelemetryStatus | null;
  onStatus?: (listener: (status: TelemetryStatus) => void) => (() => void) | undefined;
  signal?: AbortSignal;
}

export interface TelemetryRecord {
  authorId: string;
  receivedAt: number;
  topic: string;
  payload: unknown;
}

export interface MountDevTelemetryOptions {
  /** Required. */
  session?: TelemetrySession;
  runtime?: Window['tendril'] | null;
  topic?: string;
  captureConsoleError?: boolean;
  maxPerMinute?: number;
}

export interface CollectDevTelemetryOptions {
  topic?: string;
  maxEntries?: number;
  onEvent?: (record: TelemetryRecord) => unknown;
  signal?: AbortSignal;
}

const DEFAULT_TOPIC = 'dev/telemetry';
const DEFAULT_MAX_PER_MINUTE = 30;
const MAX_MESSAGE = 600;

function redact(text: unknown, limit = MAX_MESSAGE): string {
  const value = String(text ?? '')
    .replace(/([?&](?:token|code|secret|key|auth|session|sig|password)=)[^&#\s]+/gi, '$1[redacted]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[redacted]');
  return value.length > limit ? value.slice(0, limit - 1) + '…' : value;
}

function pageMeta(runtime: Window['tendril'] | null | undefined) {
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
 */
export function mountDevTelemetry({
  session,
  runtime = typeof window !== 'undefined' ? window.tendril : null,
  topic = DEFAULT_TOPIC,
  captureConsoleError = true,
  maxPerMinute = DEFAULT_MAX_PER_MINUTE,
}: MountDevTelemetryOptions = {}): Readonly<{ sendSnapshot: () => void; close: () => void }> {
  const signals = session?.signals;
  if (!session || !signals) throw new TypeError('mountDevTelemetry requires a session with signals');

  let closed = false;
  const sentIds = new Set<unknown>();
  const pendingIds = new Set<unknown>();
  const windowStamps: number[] = [];
  let lastLinkKey = '';

  const allowSend = () => {
    const now = Date.now();
    while (windowStamps[0] !== undefined && now - windowStamps[0] > 60_000) windowStamps.shift();
    if (windowStamps.length >= maxPerMinute) return false;
    windowStamps.push(now);
    return true;
  };

  const connected = () => {
    return session.status?.online === true || (session.status?.connectedPeers ?? 0) > 0;
  };

  const emit = async (payload: { kind: string; at?: number; [field: string]: unknown }): Promise<boolean> => {
    if (closed || !connected() || !allowSend()) return false;
    try {
      await signals.send(topic, {
        ...payload,
        ...pageMeta(runtime),
        at: payload.at ?? Date.now(),
      }, { ttlMs: 30_000 });
      return true;
    } catch { return false; /* Diagnostics must never throw into application code. */ }
  };

  const emitErrorEntry = (entry: { id?: unknown } | null | undefined) => {
    if (!entry || sentIds.has(entry.id) || pendingIds.has(entry.id)) return;
    pendingIds.add(entry.id);
    void emit({ kind: 'error', entry }).then(sent => {
      pendingIds.delete(entry.id);
      if (!sent) return; // Keep offline, rate-limited and failed sends eligible for the next flush.
      sentIds.add(entry.id);
      if (sentIds.size > 200) {
        const oldest = sentIds.values().next().value;
        if (oldest !== undefined) sentIds.delete(oldest);
      }
    });
  };

  const flushBuffered = () => {
    const entries = runtime?.errors?.list?.() ?? [];
    for (const entry of entries) emitErrorEntry(entry);
  };

  const sendSnapshot = () => {
    const status = session.status ?? null;
    void emit({
      kind: 'health',
      connectedPeers: status?.connectedPeers ?? 0,
      phase: status?.phase ?? null,
      errorCount: (runtime?.errors?.list?.() ?? []).length,
    });
  };

  const offErrors = runtime?.errors?.on?.(entry => emitErrorEntry(entry)) ?? (() => {});
  const offParticipation = session.onStatus?.(status => {
    const peers = status.connectedPeers ?? 0, linkKey = JSON.stringify([status.phase, peers, status.connectionRevision]);
    if (peers > 0) flushBuffered();
    if (linkKey !== lastLinkKey) { lastLinkKey = linkKey; if (peers > 0) sendSnapshot(); }
  }) ?? (() => {});

  let restoreConsole: (() => void) | null = null;
  if (captureConsoleError && typeof console !== 'undefined' && typeof console.error === 'function') {
    const original = console.error;
    console.error = (...args: unknown[]) => {
      original.apply(console, args);
      const message = redact(args.map(arg => {
        if (arg instanceof Error) return arg.stack || arg.message;
        if (typeof arg === 'string') return arg;
        try { return JSON.stringify(arg); } catch { return String(arg); }
      }).join(' '));
      void emit({ kind: 'console_error', message, at: Date.now() });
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
  let offLocalClose: (() => void) | undefined;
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
 */
export function collectDevTelemetry(
  session: TelemetrySession,
  {
    topic = DEFAULT_TOPIC,
    maxEntries = 100,
    onEvent,
    signal,
  }: CollectDevTelemetryOptions = {},
) {
  const signals = session?.signals;
  if (!signals) throw new TypeError('collectDevTelemetry requires a session with signals');
  const stop = new AbortController();
  const lifetime = signal
    ? AbortSignal.any([stop.signal, signal, session.signal].filter((value): value is AbortSignal => Boolean(value)))
    : AbortSignal.any([stop.signal, session.signal].filter((value): value is AbortSignal => Boolean(value)));
  const buffer: TelemetryRecord[] = [];
  const byDevice = new Map<string, TelemetryRecord>();

  const task = (async () => {
    try {
      for await (const frame of signals.subscribe({ topics: [topic], signal: lifetime })) {
        const record: TelemetryRecord = {
          authorId: frame.authorId,
          receivedAt: Date.now(),
          topic: frame.topic,
          payload: frame.payload,
        };
        if ((frame.payload as { kind?: unknown } | null | undefined)?.kind === 'health') {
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
