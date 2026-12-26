import type { RegisteredSensorHandle } from '@tendriller/core/contract';
import {
  TOPICS, MAX_AGE_MS, deviceId, validFix, validReply, validRequest, fresh, connected, observeConnection,
  type Sample, type Fix, type ObservationRequest, type ObservationSession, type ObservationSource,
} from './protocol.ts';

export type { Sample, Fix, ObservationRequest };

export interface ObservationSourceState {
  phase: 'stopped' | 'pending' | 'sharing';
  sharing: boolean;
  receiver: 'waiting' | 'accepted' | 'stale' | 'disconnected';
  error: string | null;
  sample: Sample | null;
}

export interface SourceSnapshot extends ObservationSourceState {
  request: ObservationRequest | null;
}

export interface SourceOptions {
  session: ObservationSession;
  runtime: Pick<Window['tendril'], 'on' | 'sensors' | 'capabilities'>;
  nativeDeviceId: string;
  onState?: (state: SourceSnapshot) => unknown;
  coalesceMs?: number;
  now?: () => number;
  navigator?: Pick<Navigator, 'geolocation'>;
  document?: Document;
  window?: Pick<Window, 'addEventListener' | 'removeEventListener'>;
}

/** One capture run. */
interface Run {
  handle: RegisteredSensorHandle;
  queued: Fix | null;
  watch: number | undefined;
  producer: ReturnType<typeof setInterval> | undefined;
  timer: ReturnType<typeof setTimeout> | null;
  sending: boolean;
  inFlight: Promise<unknown> | null;
  lastSendAt: number;
  streamId: string;
  sequence: number;
  requestId: string | null;
}

/** Standard APIs plus cooperative lifecycle; remote requests only display a prompt. */
export function createObservationSource({
  session, runtime, nativeDeviceId, onState = () => {},
  coalesceMs = 500, now = Date.now,
  navigator = globalThis.navigator, document = globalThis.document, window = globalThis.window,
}: SourceOptions) {
  if (!deviceId(nativeDeviceId) || !Number.isSafeInteger(coalesceMs) || coalesceMs < 100 || coalesceMs > 2000) {
    throw Error('Invalid observation source options.');
  }
  const owner = new AbortController();
  const lifetime = AbortSignal.any([owner.signal, session.signal]);
  lifetime.throwIfAborted();

  let run: Run | null = null;
  let request: ObservationRequest | null = null;
  let latestAccepted: Sample | null = null;
  let closed = false;
  let state: ObservationSourceState = { phase: 'stopped', sharing: false, receiver: 'waiting', error: null, sample: null };
  const sent = new Map<string, Sample>();

  const snapshot = (): SourceSnapshot => structuredClone({ ...state, request });
  const notify = () => { if (!closed) onState(snapshot()); };
  const stop = () => run?.handle?.unregister();
  const visible = () => { if (document.visibilityState !== 'visible') stop(); };

  const connection = () => {
    if (!connected(session)) {
      stop();
      sent.clear();
      state.receiver = 'disconnected';
      notify();
    } else if (state.receiver === 'disconnected') {
      state.receiver = 'waiting';
      notify();
    }
  };

  const offConnection = observeConnection(session, connection);
  const offStop = runtime.on('sensors_stopped', stop);
  document.addEventListener('visibilitychange', visible);
  window.addEventListener('pagehide', stop);

  const expiry = setInterval(() => {
    if (request && request.expiresAtMs <= now()) {
      request = null;
      notify();
    }
    if (state.receiver === 'accepted' && latestAccepted && !fresh(latestAccepted.fix, now())) {
      state.receiver = 'stale';
      notify();
    }
  }, 250);

  const done = (async () => {
    try {
      for await (const envelope of session.signals.subscribe({
        topics: [TOPICS.reply, TOPICS.request], mode: 'all', signal: lifetime,
      })) {
        if (lifetime.aborted) break;
        if (envelope.scope !== session.applicationId || envelope.authorId !== nativeDeviceId) continue;

        // Sent to this device alone (`to`); the payload names its recipient too
        const value = envelope.payload;
        if (typeof value !== 'object' || value === null || (value as { recipient?: unknown }).recipient !== session.identity.publicKey) continue;

        if (envelope.topic === TOPICS.request) {
          if (validRequest(value, now())) {
            request = structuredClone(value);
            notify();
          }
          continue; // Never start capture in a message handler.
        }

        if (!validReply(value)) continue;
        const sample = sent.get(`${value.streamId}/${value.sequence}`);
        if (!sample || value.requestId !== sample.requestId || value.sampledAtMs !== sample.fix.sampledAtMs) continue;

        if (value.status === 'accepted') {
          if (latestAccepted && sample.fix.sampledAtMs < latestAccepted.fix.sampledAtMs) continue;
          latestAccepted = sample;
          state.receiver = fresh(sample.fix, now()) ? 'accepted' : 'stale';
          state.sample = structuredClone(sample);
          notify();
        } else if (latestAccepted
          && latestAccepted.streamId === sample.streamId
          && latestAccepted.sequence === sample.sequence) {
          state.receiver = 'stale';
          notify();
        } else if (!latestAccepted) {
          state.receiver = 'stale';
          notify();
        }
      }
      if (!lifetime.aborted) {
        stop();
        state.receiver = 'disconnected';
        notify();
      }
    } catch (error) {
      if (!lifetime.aborted) {
        stop();
        state.receiver = 'disconnected';
        state.error = error instanceof Error ? error.message : String(error);
        notify();
        throw error;
      }
    }
  })();
  // Consumers may await done for diagnostics; closure always observes failure.
  done.catch(() => {});

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearInterval(expiry);
    offConnection();
    offStop();
    document.removeEventListener('visibilitychange', visible);
    window.removeEventListener('pagehide', stop);
  };
  const abort = () => {
    stop();
    release();
    state.receiver = 'disconnected';
    notify();
  };
  lifetime.addEventListener('abort', abort, { once: true });
  connection();
  notify();

  return {
    done,
    snapshot,
    stop,
    reviewedSample: (): Sample | null => (latestAccepted ? structuredClone(latestAccepted) : null),
    decline() {
      request = null;
      notify();
    },
    start(event: { readonly isTrusted?: boolean } | null | undefined, source: ObservationSource | string = 'simulated'): SourceSnapshot {
      lifetime.throwIfAborted();
      if (closed || event?.isTrusted !== true) {
        throw Error('Start sharing from a deliberate local button or keyboard action.');
      }
      if (document.visibilityState !== 'visible') throw Error('Open this page before sharing.');
      if (!['simulated', 'location'].includes(source)) throw Error('Choose the simulator or browser location.');
      if (source === 'location' && !navigator?.geolocation) {
        throw Error('Location is unavailable. The simulator remains available.');
      }

      stop();
      sent.clear();
      latestAccepted = null;

      const current: Run = {
        handle: null as unknown as RegisteredSensorHandle, // set by `register` below
        queued: null,
        watch: undefined,
        producer: undefined,
        timer: null,
        sending: false,
        inFlight: null,
        lastSendAt: -Infinity,
        streamId: crypto.randomUUID(),
        sequence: 0,
        requestId: request?.source === source && request.expiresAtMs > now() ? request.requestId : null,
      };

      // Register before the permission request. stop invalidates signal first.
      current.handle = runtime.sensors.register({
        kind: source === 'location' ? 'location' : 'observation-simulation',
        label: source === 'location' ? 'Shared location observation' : 'Simulated observation',
        state: 'pending',
        stop() {
          clearInterval(current.producer);
          clearTimeout(current.timer ?? undefined);
          current.timer = null;
          if (current.watch !== undefined) navigator.geolocation.clearWatch(current.watch);
          current.queued = null;
          if (run === current) {
            run = null;
            sent.clear();
            state.phase = 'stopped';
            state.sharing = false;
            notify();
          }
          // Capture stops synchronously. An already admitted sample keeps its
          // bounded handoff lifetime so its route can settle before the marker.
          // A timeout does not prove that transport drained; the marker remains
          // best-effort, with expiry as the fallback for loss or disconnection.
          const inFlight = current.inFlight;
          void (async () => {
            await inFlight?.catch(() => {});
            if (lifetime.aborted) return;
            await session.signals.send(
              TOPICS.stop,
              { recipient: nativeDeviceId, streamId: current.streamId },
              { ttlMs: 2000, to: nativeDeviceId, signal: AbortSignal.any([lifetime, AbortSignal.timeout(2000)]) },
            );
          })().catch(() => {});
        },
      });

      // A synchronous Stop sensors observer can cancel registration before it returns.
      if (current.handle.signal.aborted) return snapshot();

      run = current;
      state = {
        phase: 'pending',
        sharing: true,
        receiver: connected(session) ? 'waiting' : 'disconnected',
        error: null,
        sample: null,
      };
      request = null;
      notify();

      const scheduleFlush = () => {
        if (current.sending || !current.queued || current.handle.signal.aborted || current.timer !== null) return;
        const delay = Math.max(0, current.lastSendAt + coalesceMs - now());
        if (delay === 0) void flush();
        else {
          current.timer = setTimeout(() => {
            current.timer = null;
            void flush();
          }, delay);
        }
      };

      const flush = async () => {
        if (current.sending || !current.queued || current.handle.signal.aborted) return;
        const fix = current.queued;
        current.queued = null;
        if (!fresh(fix, now()) || !connected(session)) return;

        const sample: Sample = {
          recipient: nativeDeviceId,
          streamId: current.streamId,
          sequence: ++current.sequence,
          requestId: current.requestId,
          fix,
        };
        const oldestKey = sent.keys().next().value;
        if (sent.size >= 16 && oldestKey !== undefined) sent.delete(oldestKey);
        sent.set(`${sample.streamId}/${sample.sequence}`, sample);
        current.sending = true;
        current.lastSendAt = now();
        try {
          current.inFlight = session.signals.send(TOPICS.sample, sample, {
            ttlMs: Math.min(MAX_AGE_MS, 2000),
            to: nativeDeviceId,
            signal: AbortSignal.any([lifetime, AbortSignal.timeout(2000)]),
          });
          await current.inFlight;
        } catch (error) {
          if (!current.handle.signal.aborted && run === current) {
            state.error = error instanceof Error ? error.message : String(error);
            state.receiver = 'disconnected';
            notify();
          }
        } finally {
          current.inFlight = null;
          current.sending = false;
          scheduleFlush();
        }
      };

      const capture = (fix: Fix) => {
        if (current.handle.signal.aborted || run !== current) return;
        if (!validFix(fix) || !fresh(fix, now())) {
          state.error = 'Ignoring an inaccurate, invalid, or stale fix.';
          notify();
          return;
        }
        current.queued = connected(session) ? structuredClone(fix) : null;
        current.handle.setState('active');
        state.phase = 'sharing';
        state.error = null;
        notify();
        scheduleFlush();
      };

      if (source === 'simulated') {
        let index = 0;
        const sample = () => capture({
          source: 'simulated',
          sampledAtMs: now(),
          latitude: 52.52 + (++index % 100) / 100_000,
          longitude: 13.405,
          accuracyM: 4,
        });
        sample();
        current.producer = setInterval(sample, 50);
      } else {
        try {
          const watch = navigator.geolocation.watchPosition(
            position => capture({
              source: 'location',
              sampledAtMs: Math.round(position.timestamp),
              latitude: position.coords.latitude,
              longitude: position.coords.longitude,
              accuracyM: position.coords.accuracy,
            }),
            error => {
              if (current.handle.signal.aborted) return;
              state.error = error.message || 'Location unavailable. Use the simulator or type a note.';
              current.handle.unregister();
            },
            { enableHighAccuracy: false, maximumAge: 0, timeout: 10_000 },
          );
          current.watch = watch;
          if (current.handle.signal.aborted) navigator.geolocation.clearWatch(watch);
        } catch (error) {
          state.error = error instanceof Error ? error.message : String(error);
          current.handle.unregister();
          throw error;
        }
      }
      return snapshot();
    },
    async close() {
      if (closed) return;
      stop();
      closed = true;
      owner.abort();
      release();
      lifetime.removeEventListener('abort', abort);
      await done.catch(() => {});
    },
  };
}
