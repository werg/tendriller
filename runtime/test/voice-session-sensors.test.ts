import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from '../../scripts/lib/esbuild.ts';
import { RUNTIME_FEATURES } from '../resources.ts';

interface Handlers {
  onmessage?: (event: { data: unknown }) => void;
  onstop?: () => void;
}

const voiceCode = await build({
  entryPoints: [new URL('../src/voice/index.ts', import.meta.url).pathname],
  bundle: true, format: 'iife', globalName: 'Voice', platform: 'browser', write: false,
});
const sensorCode = await build({
  entryPoints: [new URL('../src/sensors.ts', import.meta.url).pathname],
  bundle: true, format: 'iife', globalName: 'Sensors', platform: 'browser', write: false,
});
const tick = async (): Promise<void> => { for (let i = 0; i < 100; i++) await Promise.resolve(); };

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function locks() {
  let owner: object | null = null;
  return {
    get occupied() { return owner !== null; },
    async request(_name: string, _options: unknown, callback: (lock: object | null) => unknown) {
      const lock = owner === null ? {} : null;
      if (lock) owner = lock;
      try { return await callback(lock); }
      finally { if (lock && owner === lock) owner = null; }
    },
  };
}

function environment(
  manager: ReturnType<typeof locks>,
  pendingNative: ReturnType<typeof deferred<unknown>> | null = null,
  { holdMetadata = false, consent = () => true }: { holdMetadata?: boolean; consent?: () => boolean | Promise<boolean> } = {},
) {
  const events = new Map<string, Set<(payload: unknown) => void>>();
  const storage = new Map<string, string>();
  const transcripts: string[] = [];
  const states: unknown[] = [];
  const tracks: Track[] = [];
  const workers: Worker[] = [];
  const resourceRequests: Array<ReturnType<typeof deferred<Response>> & { signal?: AbortSignal; complete(): void }> = [];
  let nativeCalls = 0, recorderStarts = 0;
  class Track extends EventTarget {
    kind = 'audio'; readyState = 'live'; muted = false; stopCalls = 0;
    constructor() { super(); tracks.push(this); }
    stop() { this.readyState = 'ended'; this.stopCalls++; }
    clone() { const track = new Track(); track.readyState = this.readyState; return track; }
  }
  class Stream extends EventTarget {
    tracks: Track[];
    constructor(current = [new Track()]) { super(); this.tracks = current; }
    getTracks() { return [...this.tracks]; }
    getAudioTracks() { return this.getTracks(); }
  }
  class MediaRecorder {
    state = 'inactive'; mimeType = 'audio/webm'; stream: unknown;
    constructor(stream: unknown) { this.stream = stream; }
    start() { this.state = 'recording'; recorderStarts++; }
    stop() { this.state = 'inactive'; queueMicrotask(() => (this as Handlers).onstop?.()); }
  }
  class Worker {
    terminated = false;
    constructor() { workers.push(this); }
    postMessage(message: { id: number; action: string }) {
      if (message.action === 'init' || message.action === 'init-tinyasr') queueMicrotask(() => (this as Handlers).onmessage?.({ data: { id: message.id, ready: true } }));
    }
    terminate() { this.terminated = true; }
  }
  class OfflineAudioContext {}
  const win = Object.assign(new EventTarget(), {
    Worker, OfflineAudioContext, MediaStreamTrack: Track, MediaStream: Stream, setTimeout, clearTimeout,
    speechSynthesis: { speaking: false, cancel() {}, speak() {} },
  });
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const navigator = {
    language: 'en-US', locks: manager,
    mediaDevices: { getUserMedia() { nativeCalls++; return pendingNative?.promise || Promise.resolve(new Stream()); } },
  };
  const runtime = {
    identity: { page: 'shared-page', base: 'https://speech.test/page/' },
    assetUrl: (path: string) => new URL(path, 'https://speech.test/runtime/').href,
    on(name: string, callback: (payload: unknown) => void) {
      if (!events.has(name)) events.set(name, new Set());
      events.get(name)!.add(callback);
      return () => events.get(name)!.delete(callback);
    },
  };
  const context: Record<string, unknown> = {
    window: win, document: doc, navigator, Worker, OfflineAudioContext, MediaRecorder,
    URL, DOMException, AbortController, Blob, Float32Array, ArrayBuffer, setTimeout, clearTimeout,
    setInterval() {}, queueMicrotask, location: { href: runtime.identity.base },
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) },
    fetch: async (_url: unknown, options?: RequestInit) => {
      if (!holdMetadata) return new Response(JSON.stringify({ features: RUNTIME_FEATURES }));
      const requested = deferred<Response>();
      const signal = options?.signal ?? undefined;
      const aborted = () => requested.reject(new DOMException('Metadata request cancelled', 'AbortError'));
      signal?.addEventListener('abort', aborted, { once: true });
      if (signal?.aborted) aborted();
      resourceRequests.push({ ...requested, signal, complete() { requested.resolve(new Response(JSON.stringify({ features: RUNTIME_FEATURES }))); } });
      try { return await requested.promise; } finally { signal?.removeEventListener('abort', aborted); }
    },
  };
  runInNewContext(sensorCode.outputFiles[0].text, context);
  const loadedSensors = context as typeof context & { Sensors: typeof import('../src/sensors.ts') };
  const tracker = loadedSensors.Sensors.installSensorWrappers();
  runInNewContext(voiceCode.outputFiles[0].text, context);
  const loadedVoice = context as typeof context & { Voice: typeof import('../src/voice/index.ts') };
  const voice = loadedVoice.Voice.createVoice(runtime as unknown as Parameters<typeof loadedVoice.Voice.createVoice>[0], {
    consent,
    transcript: text => transcripts.push(text),
    status: value => states.push(value),
  });
  return {
    voice, tracker, tracks, workers, transcripts, states, Track, Stream, resourceRequests,
    get nativeCalls() { return nativeCalls; },
    get recorderStarts() { return recorderStarts; },
    stopSensors() {
      const count = tracker.stopAll();
      for (const listener of events.get('sensors_stopped') || []) listener({ count });
      return count;
    },
  };
}

for (const outcome of ['grant', 'denial'] as const) test(`Stop sensors preserves native microphone ownership through early wrapper rejection and a late ${outcome}`, async () => {
  const manager = locks(), native = deferred<unknown>();
  const first = environment(manager, native), second = environment(manager);
  try {
    const opening = first.voice.startCapture(); await tick();
    assert.equal(first.nativeCalls, 1, 'the first native permission chooser is pending');
    assert.deepEqual([...first.tracker.status().pending], ['microphone']);
    assert.equal(manager.occupied, true);
    assert.equal(first.stopSensors(), 1);
    await opening; await tick();
    assert.deepEqual([...first.tracker.status().pending], [], 'Stop sensors still rejects its public wrapper immediately');
    assert.equal(first.voice.microphoneActive, false);
    assert.equal(manager.occupied, true, 'early wrapper rejection must not release the still-unanswered native acquisition');
    await second.voice.startCapture();
    assert.equal(second.nativeCalls, 0, 'another tab cannot open a parallel native microphone chooser');
    assert.match(String(second.voice.captureStatus.message ?? ''), /Another tab/i);

    let lateTracks: Array<{ readyState: string }> = [];
    if (outcome === 'grant') {
      lateTracks = [new first.Track(), new first.Track()];
      native.resolve(new first.Stream(lateTracks as InstanceType<typeof first.Track>[]));
    } else native.reject(new DOMException('Permission denied', 'NotAllowedError'));
    await tick();
    assert.ok(lateTracks.every(track => track.readyState === 'ended'), 'every late native track is stopped before releasing ownership');
    assert.equal(first.recorderStarts, 0, 'a cancelled late grant is never recorded');
    assert.deepEqual(first.transcripts, []);
    assert.equal(manager.occupied, false);

    await second.voice.startCapture();
    assert.equal(second.nativeCalls, 1, 'a fresh local start succeeds after the old native request actually ends');
    assert.equal(second.voice.microphoneActive, true);
    assert.equal(second.recorderStarts, 1);
    second.voice.stop(); await tick();
    assert.ok(second.tracks.every(track => track.readyState === 'ended'));
    assert.equal(manager.occupied, false);
  } finally {
    native.reject(new DOMException('Test finished', 'AbortError'));
    first.voice.dispose(); second.voice.dispose(); await tick();
  }
});

test('a late warm preparation cannot replace a newer recording or hide its live microphone', async () => {
  const env = environment(locks(), null, { holdMetadata: true });
  try {
    const first = env.voice.prepareCapture(); const firstDone = Promise.allSettled([first]); await tick();
    const second = env.voice.prepareCapture(); const secondDone = Promise.allSettled([second]); await tick();
    const starting = env.voice.startCapture(); await tick();
    assert.ok(env.resourceRequests.length >= 2);
    env.resourceRequests.at(-1)!.complete();
    await starting; await tick();
    assert.equal(env.nativeCalls, 1); assert.equal(env.recorderStarts, 1);
    assert.equal(env.voice.microphoneActive, true);
    for (const request of env.resourceRequests.slice(0, -1)) request.complete();
    await Promise.all([firstDone, secondDone]); await tick();
    assert.equal(env.workers.length, 1, 'superseded warm work must not allocate an orphan worker');
    assert.equal(env.voice.microphoneActive, true, 'the adapter still owns and reports the actual recording');
    env.voice.stop(); await tick();
    assert.ok(env.tracks.every(track => track.readyState === 'ended'), 'Stop must close the real recording, not a stale replacement');
    assert.deepEqual(env.transcripts, []);
  } finally {
    for (const request of env.resourceRequests) request.complete();
    env.voice.dispose(); await tick();
  }
});
