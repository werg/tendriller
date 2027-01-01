import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';
import { build } from '../lib/esbuild.ts';
import { RUNTIME_FEATURES } from '../../runtime/resources.ts';

interface MediaStreamLike {
  getTracks(): TrackLike[];
}

interface EnvOptions {
  media?: (constraints: { audio?: boolean; video?: boolean }, stream: (kind?: string) => MediaStreamLike) => Promise<MediaStreamLike>;
  consent?: (request?: { language?: string }) => boolean | Promise<boolean>;
  decode?: () => Promise<DecodedAudioLike>;
  encode?: (callback: (blob: Blob) => void, canvas: FakeCanvas) => void;
}

interface TrackLike extends EventTarget {
  kind: string;
  readyState: string;
  stop(): void;
  clone(): TrackLike;
}

interface DecodedAudioLike {
  numberOfChannels: number;
  length: number;
  sampleRate: number;
  getChannelData(): Float32Array;
}

interface FakeCanvas {
  width: number;
  height: number;
  drawn: unknown[] | null;
  getContext(): { drawImage(...values: unknown[]): void };
  toBlob(callback: (blob: Blob) => void, type: string): void;
}

interface WorkerMessage {
  id: number;
  action: string;
  language?: string;
}

interface VoiceDraft {
  text: string;
  context: { task: string; revision: { sequence: number } };
}

interface ControllerStatus {
  phase: string;
  error?: string;
  microphoneActive: boolean;
  sensors: { pending: string[] };
}

const sources = {
  Camera: '../../docs/tutorial/shared/media/camera.ts',
  VoiceControls: '../../docs/tutorial/shared/media/voice.ts',
  Sensors: '../../runtime/src/sensors.ts',
  Voice: '../../runtime/src/voice/index.ts',
};
const bundles = await Promise.all(Object.entries(sources).map(async ([name, path]) => {
  const result = await build({ entryPoints: [new URL(path, import.meta.url).pathname], bundle: true,
    platform: 'browser', format: 'iife', globalName: name, write: false });
  return result.outputFiles[0].text;
}));
const flush = async (): Promise<void> => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const gesture = { isTrusted: true };
function deferred<T = void>(): PromiseWithResolvers<T> { return Promise.withResolvers<T>(); }

function environment({ media, consent = () => true, decode, encode }: EnvOptions = {}) {
  const handlers = new Map<string, Set<(value: unknown) => void>>();
  const tracks: TrackLike[] = [];
  const workers: Worker[] = [];
  const recordings: MediaRecorder[] = [];
  const drafts: VoiceDraft[] = [];
  const settings = new Map<string, string>();
  const statuses: ControllerStatus[] = [];
  const canvases: FakeCanvas[] = [];
  let acquisitions = 0, fetches = 0;
  class Track extends EventTarget implements TrackLike {
    kind = 'video';
    readyState = 'live';
    stop(): void { this.readyState = 'ended'; }
    clone(): TrackLike { return new Track(); }
  }
  class Stream extends EventTarget implements MediaStreamLike {
    track: TrackLike;
    constructor(track: TrackLike) { super(); this.track = track; }
    getTracks(): TrackLike[] { return [this.track]; }
    clone(): Stream { return new Stream(this.track.clone()); }
  }
  const stream = (kind = 'video'): Stream => { const track = new Track(); track.kind = kind; tracks.push(track); return new Stream(track); };
  class Worker {
    messages: WorkerMessage[] = [];
    terminated = false;
    onmessage?: (event: { data: object }) => void;
    constructor() { workers.push(this); }
    postMessage(message: WorkerMessage): void { this.messages.push(message); }
    terminate(): void { this.terminated = true; }
    respond(action: string, value: Record<string, unknown> = {}): void {
      const message = this.messages.findLast(item => item.action === action || (action === 'init' && item.action === 'init-tinyasr'));
      assert(message, `No ${action} request`);
      this.onmessage?.({ data: { id: message.id, ...value } });
    }
  }
  class MediaRecorder {
    state = 'inactive';
    mimeType = 'audio/webm';
    stream: Stream;
    ondataavailable?: (event: { data: Blob }) => void;
    onstop?: () => void;
    constructor(value: Stream) { this.stream = value; recordings.push(this); }
    start(): void { this.state = 'recording'; }
    stop(): void { this.state = 'inactive'; queueMicrotask(() => { this.ondataavailable?.({ data: new Blob(['audio']) }); this.onstop?.(); }); }
  }
  const decoded = (): DecodedAudioLike => ({ numberOfChannels: 1, length: 1, sampleRate: 16000, getChannelData: () => new Float32Array([0]) });
  class OfflineAudioContext { decodeAudioData(): Promise<DecodedAudioLike> { return decode ? decode() : Promise.resolve(decoded()); } }
  const window = Object.assign(new EventTarget(), { MediaStreamTrack: Track, MediaStream: Stream, Worker, OfflineAudioContext,
    setTimeout, clearTimeout, speechSynthesis: { speaking: false, speak() {}, cancel() {} } });
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible', createElement(name: string): FakeCanvas {
    assert.equal(name, 'canvas');
    const canvas: FakeCanvas = { width: 0, height: 0, drawn: null,
      getContext: () => ({ drawImage(...values: unknown[]) { canvas.drawn = values; } }),
      toBlob(callback: (blob: Blob) => void, type: string) { if (encode) encode(callback, canvas); else callback(new Blob(['frame'], { type })); } };
    canvases.push(canvas); return canvas;
  } });
  let locked = false;
  const navigator = { language: 'en-US', locks: { async request(_name: string, _options: unknown, callback: (lock: object | null) => Promise<unknown>) {
    if (locked) return callback(null);
    locked = true; try { return await callback({}); } finally { locked = false; }
  } }, mediaDevices: { getUserMedia(constraints: { audio?: boolean; video?: boolean }) {
    acquisitions++; return media ? media(constraints, stream) : Promise.resolve(stream(constraints.audio ? 'audio' : 'video'));
  } } };
  const emit = (type: string, value: unknown): void => { for (const callback of handlers.get(type) ?? []) callback(value); };
  const runtime = {
    identity: { page: 'test', base: 'https://page.example/' },
    assetUrl: (path: string) => `https://page.example/runtime/${path}`,
    on(type: string, listener: (value: unknown) => void) {
      let set = handlers.get(type);
      if (!set) { set = new Set(); handlers.set(type, set); }
      set.add(listener);
      return () => set.delete(listener);
    },
    sensors: {
      status: () => tracker.status(),
      on: (listener: (status: unknown) => void) => tracker.onChange(() => listener(tracker.status())),
      stopAll() { const count = tracker.stopAll(); emit('sensors_stopped', { count }); return count; },
    },
  };
  const context = {
    window, document, navigator, URL, Blob, DOMException, AbortController, AbortSignal, Event, EventTarget,
    structuredClone, crypto: webcrypto, Float32Array, MediaRecorder, OfflineAudioContext, Worker, queueMicrotask, setTimeout, clearTimeout,
    setInterval() {}, clearInterval() {}, location: { href: runtime.identity.base },
    SpeechSynthesisUtterance: class { text: string; constructor(text: string) { this.text = text; } },
    localStorage: { getItem: (key: string) => settings.get(key) ?? null, setItem: (key: string, value: string) => { settings.set(key, value); } },
    fetch: async () => { fetches++; return { ok: true, json: async () => ({ features: structuredClone(RUNTIME_FEATURES) }) }; },
    Sensors: undefined as unknown as { installSensorWrappers(): { status(): unknown; onChange(fn: () => void): () => void; stopAll(): number } },
    Voice: undefined as unknown,
    Camera: undefined as unknown as { createCameraController(options: { runtime: typeof runtime; video: typeof video; onStatus: (value: ControllerStatus) => void }): {
      start(ev: { isTrusted: boolean }): Promise<void>;
      capture(): Promise<Blob>;
      stop(): void;
      useFile(file: Blob): Blob;
      snapshot(): ControllerStatus;
      dispose(): void;
    } },
    VoiceControls: undefined as unknown as { createVoiceController(options: Record<string, unknown>): {
      prepare(ev: { isTrusted: boolean }): Promise<void>;
      start(ev: { isTrusted: boolean }, opts: { context: Record<string, unknown>; language?: string }): Promise<void>;
      finish(): void;
      cancel(): void;
      snapshot(): ControllerStatus;
      dispose(): void;
    } },
  };
  for (const bundle of bundles) runInNewContext(bundle, context);
  const tracker = context.Sensors.installSensorWrappers();
  const video = { srcObject: null as MediaStreamLike | null, videoWidth: 2400, videoHeight: 1200, play: async () => {}, pause() {} };
  return { context, runtime, video, stream, document, window, navigator, workers, recordings, tracks, drafts, statuses, settings, canvases, decoded,
    get acquisitions() { return acquisitions; }, get fetches() { return fetches; },
    camera() { return context.Camera.createCameraController({ runtime, video, onStatus: (value: ControllerStatus) => statuses.push(value) }); },
    voice(options: Record<string, unknown> = {}) {
      return context.VoiceControls.createVoiceController({ runtime, consent, onDraft: (value: VoiceDraft) => drafts.push(value),
        onStatus: (value: ControllerStatus) => statuses.push(value), loadVoice: async () => context.Voice, ...options });
    },
    async prepared(controller: { prepare(ev: { isTrusted: boolean }): Promise<void> }) {
      const preparing = controller.prepare(gesture); await flush(); workers.at(-1)!.respond('init'); await preparing;
    },
  };
}

test('camera is inert, requests from a gesture, and rejects Cancel before releasing a late grant', async () => {
  const grant = deferred<MediaStreamLike>(), env = environment({ media: () => grant.promise }), camera = env.camera();
  assert.equal(env.acquisitions, 0);
  await assert.rejects(camera.start({ isTrusted: false }), /deliberate/);
  const starting = camera.start(gesture), rejected = assert.rejects(starting, { name: 'AbortError' });
  await flush(); assert.deepEqual([...camera.snapshot().sensors.pending], ['camera']);
  camera.stop(); await rejected;
  const late = env.stream(); grant.resolve(late); await flush();
  assert.equal(late.getTracks()[0].readyState, 'ended'); assert.equal(env.video.srcObject, null);
  assert.equal(camera.snapshot().phase, 'idle'); camera.dispose();
});

test('camera stops live tracks before encoding and discards a cancelled asynchronous frame', async () => {
  let finish: (blob: Blob) => void = () => assert.fail('nothing is encoding');
  const env = environment({ encode: callback => { finish = callback; } }), camera = env.camera();
  await camera.start(gesture);
  const captured = camera.capture(), rejected = assert.rejects(captured, { name: 'AbortError' });
  assert.equal(env.tracks[0].readyState, 'ended'); assert.equal(env.video.srcObject, null);
  assert.deepEqual(env.canvases[0].drawn!.slice(1), [0, 0, 1280, 640]);
  camera.stop(); await rejected; finish(new Blob(['late'], { type: 'image/jpeg' })); await flush();
  assert.equal(camera.snapshot().phase, 'idle'); camera.dispose();
});

test('camera visibility and Stop all stop actual resources; a file remains a complete fallback', async () => {
  const env = environment(), camera = env.camera();
  await camera.start(gesture); const blob = await camera.capture();
  assert.equal(blob.type, 'image/jpeg'); assert.equal(env.tracks[0].readyState, 'ended');
  await camera.start(gesture); env.document.visibilityState = 'hidden'; env.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(env.tracks[1].readyState, 'ended');
  env.document.visibilityState = 'visible'; env.document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(env.acquisitions, 2, 'Restoring visibility must not reacquire a camera.');
  await camera.start(gesture); env.runtime.sensors.stopAll(); assert.equal(env.tracks[2].readyState, 'ended');
  const file = new Blob(['chosen'], { type: 'image/png' }); assert.equal(camera.useFile(file), file);
  assert.throws(() => camera.useFile(new Blob(['active'], { type: 'image/svg+xml' })), /JPEG, PNG or WebP/);
  assert.equal(env.acquisitions, 3); camera.dispose();
});

test('voice uses real core preparation and cancels pending microphone permission without a late draft', async () => {
  const grant = deferred<MediaStreamLike>(), env = environment({ media: () => grant.promise }), voice = env.voice();
  assert.equal(env.fetches, 0); assert.equal(env.acquisitions, 0);
  assert.equal(voice.snapshot().microphoneActive, false);
  await env.prepared(voice); assert.equal(env.acquisitions, 0, 'Preparing the actual adapter must not acquire the microphone.');
  assert.equal(voice.snapshot().microphoneActive, false);
  const starting = voice.start(gesture, { context: { task: 'original', revision: 'r1' } }), rejected = assert.rejects(starting, { name: 'AbortError' });
  await flush();
  assert.equal(voice.snapshot().phase, 'preparing');
  assert.equal(voice.snapshot().microphoneActive, false, 'Permission waiting is not active microphone use.');
  assert.equal(env.statuses.every(status => status.microphoneActive === false), true);
  env.runtime.sensors.stopAll(); await rejected;
  const late = env.stream('audio'); grant.resolve(late); await flush();
  assert.equal(late.getTracks()[0].readyState, 'ended'); assert.equal(env.recordings.length, 0);
  assert.equal(voice.snapshot().microphoneActive, false);
  assert.deepEqual(env.drafts, []); voice.dispose();
});

test('voice cancels decoding and keeps a later reviewed transcript bound to its original context', async () => {
  const decoding = deferred<DecodedAudioLike>(); let delay = true;
  const env = environment({ decode: () => delay ? decoding.promise : Promise.resolve(env.decoded()) }), voice = env.voice();
  await env.prepared(voice); await voice.start(gesture, { context: { task: 'discarded' } }); voice.finish(); await flush();
  assert.equal(voice.snapshot().microphoneActive, false, 'Finish releases the microphone before decoding.');
  voice.cancel(); decoding.resolve(env.decoded()); await flush(); assert.equal(env.drafts.length, 0);
  delay = false; const context = { task: 'second', revision: { sequence: 2 } };
  const restarted = voice.start(gesture, { context }); await flush();
  env.workers.at(-1)!.respond('init'); await restarted;
  assert.equal(voice.snapshot().microphoneActive, true);
  context.task = 'mutated form'; context.revision.sequence = 99;
  voice.finish(); await flush(); env.workers.at(-1)!.respond('transcribe', { text: '  editable suggestion  ' }); await flush();
  assert.equal(env.drafts.length, 1); assert.equal(env.drafts[0].text, 'editable suggestion');
  assert.equal(env.drafts[0].context.task, 'second'); assert.equal(env.drafts[0].context.revision.sequence, 2);
  assert.equal(voice.snapshot().phase, 'draft'); assert.equal(env.tracks.every(track => track.readyState === 'ended'), true);
  assert.equal(voice.snapshot().microphoneActive, false);
  voice.dispose();
});

test('voice cancellation during consent prevents downloads and hidden pages never restart recording', async () => {
  const decision = deferred<boolean>(), env = environment({ consent: () => decision.promise }), voice = env.voice();
  const preparing = voice.prepare(gesture), rejected = assert.rejects(preparing, { name: 'AbortError' });
  await flush(); voice.cancel(); await rejected; decision.resolve(true); await flush();
  assert.equal(env.fetches, 0); assert.equal(env.acquisitions, 0); voice.dispose();

  const visible = environment(), controls = visible.voice(); await visible.prepared(controls);
  await controls.start(gesture, { context: { task: 'visible' } });
  assert.equal(controls.snapshot().microphoneActive, true);
  visible.document.visibilityState = 'hidden'; visible.document.dispatchEvent(new Event('visibilitychange')); await flush();
  visible.document.visibilityState = 'visible'; visible.document.dispatchEvent(new Event('visibilitychange')); await flush();
  assert.equal(visible.acquisitions, 1); assert.equal(visible.tracks[0].readyState, 'ended'); assert.deepEqual(visible.drafts, []);
  assert.equal(controls.snapshot().microphoneActive, false);
  controls.dispose();
});

test('voice captures a regional language before loading and consent, then uses that language for transcription', async () => {
  const loading = deferred<unknown>(), decision = deferred<boolean>(), disclosures: ({ language?: string } | undefined)[] = [];
  const env = environment({ consent: request => { disclosures.push(request); return decision.promise; } });
  const voice = env.voice({ loadVoice: () => loading.promise });
  const choice = { context: { task: 'original' }, language: 'de-de' };
  const starting = voice.start(gesture, choice);
  choice.language = 'fr-FR'; choice.context.task = 'changed while loading';
  await flush(); assert.equal(voice.snapshot().microphoneActive, false); assert.equal(env.acquisitions, 0);
  loading.resolve(env.context.Voice); await flush();
  assert.equal(disclosures.length, 1); assert.equal(disclosures[0]?.language, 'de-DE');
  choice.language = 'it-IT';
  assert.equal(env.fetches, 0); assert.equal(env.acquisitions, 0);
  assert.equal(voice.snapshot().phase, 'preparing'); assert.equal(voice.snapshot().microphoneActive, false);
  decision.resolve(true); await flush();
  assert.equal(env.acquisitions, 0, 'Model preparation still precedes microphone use.');
  env.workers.at(-1)!.respond('init'); await starting;
  assert.equal(voice.snapshot().microphoneActive, true);
  assert.equal(env.statuses.some(status => status.microphoneActive === true), true);
  voice.finish(); assert.equal(voice.snapshot().microphoneActive, false); await flush();
  assert.equal(env.workers.at(-1)!.messages.findLast(message => message.action === 'transcribe')?.language, 'de');
  env.workers.at(-1)!.respond('transcribe', { text: 'review this' }); await flush();
  assert.equal(env.drafts[0].context.task, 'original');
  assert.equal(JSON.parse(env.settings.get('tendril:voice:test:preferences') ?? '{}').language, 'de-DE');
  voice.dispose(); assert.equal(voice.snapshot().microphoneActive, false);
});

test('invalid and unsupported explicit languages never start capture or silently substitute English', async () => {
  const disclosures: ({ language?: string } | undefined)[] = [], env = environment({ consent: request => { disclosures.push(request); return true; } }), voice = env.voice();
  await assert.rejects(voice.start(gesture, { context: { task: 'invalid' }, language: 'not_a_tag' }), { name: 'RangeError' });
  assert.equal(voice.snapshot().phase, 'error'); assert.equal(voice.snapshot().microphoneActive, false);
  assert.equal(disclosures.length, 0); assert.equal(env.acquisitions, 0);
  await voice.start(gesture, { context: { task: 'unsupported' }, language: 'eo' });
  assert.equal(disclosures[0]?.language, 'eo');
  assert.equal(voice.snapshot().phase, 'error'); assert.match(voice.snapshot().error ?? '', /supported speech language/i);
  assert.equal(voice.snapshot().microphoneActive, false); assert.equal(env.acquisitions, 0); assert.equal(env.fetches, 0);
  assert.deepEqual(env.drafts, []); voice.dispose();
});

test('a new language attempt cancels old consent and ignores its late answer', async () => {
  const decision = deferred<boolean>(), disclosures: ({ language?: string } | undefined)[] = [];
  const env = environment({ consent: request => { disclosures.push(request); return disclosures.length === 1 ? decision.promise : true; } });
  const voice = env.voice();
  const old = voice.start(gesture, { context: { task: 'obsolete' }, language: 'de-DE' });
  const rejected = assert.rejects(old, { name: 'AbortError' }); await flush();
  const starting = voice.start(gesture, { context: { task: 'new' }, language: 'fr-FR' });
  await rejected; await flush();
  assert.deepEqual(disclosures.map(request => request?.language), ['de-DE', 'fr-FR']);
  decision.resolve(true); await flush(); env.workers.at(-1)!.respond('init'); await starting;
  assert.equal(env.acquisitions, 1); assert.equal(voice.snapshot().microphoneActive, true);
  voice.finish(); await flush();
  assert.equal(env.workers.at(-1)!.messages.findLast(message => message.action === 'transcribe')?.language, 'fr');
  env.workers.at(-1)!.respond('transcribe', { text: 'new candidate' }); await flush();
  assert.equal(env.drafts.length, 1); assert.equal(env.drafts[0].context.task, 'new');
  voice.cancel(); assert.equal(voice.snapshot().microphoneActive, false); voice.dispose();
});
