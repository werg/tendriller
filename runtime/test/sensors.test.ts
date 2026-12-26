import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from '../../scripts/lib/esbuild.ts';

const built = await build({
  entryPoints: [new URL('../src/sensors.ts', import.meta.url).pathname],
  bundle: true, platform: 'browser', format: 'iife', globalName: 'Sensors', write: false,
});
const flush = async (): Promise<void> => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

interface SensorStatus {
  active: string[];
  pending: string[];
  resources?: Array<{ state: string; label: string }>;
}

interface SensorHandle {
  signal: AbortSignal;
  setState(state: string): void;
  unregister(opts?: { acknowledgeFailure?: boolean }): void;
}

interface SensorTracker {
  status(): SensorStatus;
  onChange(fn: () => void): () => void;
  stopAll(): number;
  register(opts: { kind: string; label?: string; state?: string; stop(): unknown }): SensorHandle;
}

function environment(media: {
  getUserMedia?: (constraints?: { video?: boolean; audio?: boolean }) => Promise<unknown>;
  getDisplayMedia?: (constraints?: { video?: boolean; audio?: boolean }) => Promise<unknown>;
} = {}) {
  const win = new EventTarget();
  const watches = new Set<number>();
  const watchRequests = new Map<number, { success: (v: unknown) => void; error: (e: unknown) => void; options?: unknown }>();
  const locationRequests: Array<{ success: (v: unknown) => void; error: (e: unknown) => void; options?: unknown }> = [];
  let calls = 0;
  let track: Track | undefined;
  let nextWatch = 0;
  let now = Date.now();
  class Track extends EventTarget {
    kind: string;
    readyState: string;
    stopCalls: number;
    source: symbol;
    constructor(kind = 'video') { super(); this.kind = kind; this.readyState = 'live'; this.stopCalls = 0; this.source = Symbol(); }
    stop() { this.stopCalls++; this.readyState = 'ended'; }
    clone() { return nativeCloneTrack(this); }
  }
  const nativeCloneTrack = (source: Track): Track => {
    const copy = new Track(source.kind); copy.readyState = source.readyState; copy.source = source.source; return copy;
  };
  class Stream extends EventTarget {
    tracks: Track[];
    reads = 0;
    unstableOrder = false;
    constructor(tracks: Track[] = []) { super(); this.tracks = [...tracks]; }
    getTracks() { return this.unstableOrder && ++this.reads % 2 ? [...this.tracks].reverse() : [...this.tracks]; }
    clone() { return new Stream(this.tracks.map(nativeCloneTrack)); }
    addTrack(t: Track) { if (!this.tracks.includes(t)) this.tracks.push(t); }
    addRemoteTrack(t: Track) {
      this.addTrack(t);
      this.dispatchEvent(Object.assign(new Event('addtrack'), { track: t }));
    }
  }
  class Recognition extends EventTarget {
    start() {}
    abort() { this.dispatchEvent(new Event('end')); }
  }
  Object.assign(win, { MediaStreamTrack: Track, MediaStream: Stream, SpeechRecognition: Recognition });
  const defaultMedia = (constraints?: { video?: boolean; audio?: boolean }) => {
    const tracks: Track[] = [];
    if (constraints?.video) tracks.push(new Track('video'));
    if (constraints?.audio) tracks.push(new Track('audio'));
    track = tracks[0];
    return Promise.resolve(new Stream(tracks));
  };
  const navigator = {
    mediaDevices: {
      getUserMedia(...args: [constraints?: { video?: boolean; audio?: boolean }]) { calls++; return (media.getUserMedia ?? defaultMedia)(...args); },
      getDisplayMedia(...args: [constraints?: { video?: boolean; audio?: boolean }]) { calls++; return (media.getDisplayMedia ?? defaultMedia)(...args); },
    },
    geolocation: {
      watchPosition(success: (v: unknown) => void, error?: (e: unknown) => void, options?: unknown) {
        const id = ++nextWatch; watches.add(id); watchRequests.set(id, { success, error: error ?? (() => {}), options }); return id;
      },
      getCurrentPosition(success: (v: unknown) => void, error?: (e: unknown) => void, options?: unknown) {
        locationRequests.push({ success, error: error ?? (() => {}), options });
      },
      clearWatch(id: number) { watches.delete(id); },
    },
  };
  class FakeDate extends Date { static override now() { return now; } }
  const context: Record<string, unknown> = {
    window: win, navigator, queueMicrotask, setInterval() {}, setTimeout() {},
    Date: FakeDate, DOMException, AbortController,
  };
  runInNewContext(built.outputFiles[0].text, context);
  const tracker = (context.Sensors as { installSensorWrappers(): SensorTracker }).installSensorWrappers();
  return {
    tracker, window: win, navigator, watches, watchRequests, locationRequests, Track, Stream, Recognition,
    advance(ms: number) { now += ms; },
    get calls() { return calls; },
    get track() { return track!; },
  };
}

test('observation never requests permissions, and stop covers tracks, clones, location, motion and recognition', async () => {
  const env = environment(); assert.equal(env.calls, 0);
  await env.navigator.mediaDevices.getUserMedia({ video: true }); const copy = env.track.clone();
  env.navigator.geolocation.watchPosition(() => {}); const motion = () => {};
  env.window.addEventListener('devicemotion', motion); const recognition = new env.Recognition(); recognition.start();
  await flush(); assert.deepEqual([...env.tracker.status().active], ['camera', 'microphone', 'location', 'motion']);
  assert.equal(env.tracker.stopAll(), 5); assert.equal(env.track.readyState, 'ended'); assert.equal(copy.readyState, 'ended');
  assert.equal(env.watches.size, 0); assert.deepEqual([...env.tracker.status().active], []);
});

test('sensor status separates active media from concurrent pending requests and settles every outcome', async () => {
  const first = deferred<unknown>(), second = deferred<unknown>(), denied = deferred<unknown>();
  const requests = [first, second, denied];
  const env = environment({ getUserMedia: () => requests.shift()!.promise });
  const changes: Array<{ active: string[]; pending: string[] }> = [];
  const status = () => ({ active: [...env.tracker.status().active], pending: [...env.tracker.status().pending] });
  env.tracker.onChange(() => changes.push(status()));
  const a = env.navigator.mediaDevices.getUserMedia({ video: true });
  await flush();
  assert.deepEqual(status(), { active: [], pending: ['camera'] });
  first.resolve(new env.Stream([new env.Track('video')])); await a; await flush();
  assert.deepEqual(status(), { active: ['camera'], pending: [] });
  const b = env.navigator.mediaDevices.getUserMedia({ video: true });
  const c = env.navigator.mediaDevices.getUserMedia({ video: true, audio: true });
  const rejection = assert.rejects(c, { name: 'NotAllowedError' });
  await flush();
  assert.deepEqual(status(), { active: ['camera'], pending: ['camera', 'microphone'] });
  denied.reject(new DOMException('Denied', 'NotAllowedError')); await rejection; await flush();
  assert.deepEqual(status(), { active: ['camera'], pending: ['camera'] });
  second.resolve(new env.Stream([new env.Track('video')])); await b; await flush();
  assert.deepEqual(status(), { active: ['camera'], pending: [] });
  assert.equal(env.tracker.stopAll(), 2);
  assert.deepEqual(status(), { active: [], pending: [] });
  assert.deepEqual(changes, [
    { active: [], pending: ['camera'] },
    { active: ['camera'], pending: [] },
    { active: ['camera'], pending: ['camera', 'microphone'] },
    { active: ['camera'], pending: ['camera'] },
    { active: ['camera'], pending: [] },
    { active: [], pending: [] },
  ]);
});

test('pending location stays cancellable until its native result, without claiming an active fix', async () => {
  const env = environment(), changes: Array<{ active: string[]; pending: string[] }> = [];
  const status = () => ({ active: [...env.tracker.status().active], pending: [...env.tracker.status().pending] });
  env.tracker.onChange(() => changes.push(status()));
  env.navigator.geolocation.getCurrentPosition(() => {}); await flush();
  assert.deepEqual(status(), { active: [], pending: ['location'] });
  env.advance(60_000);
  assert.deepEqual(status(), { active: [], pending: ['location'] }, 'an unanswered request does not expire with the recent-fix indicator');
  assert.equal(env.tracker.stopAll(), 1);
  assert.deepEqual(status(), { active: [], pending: [] });
  env.locationRequests[0].success('late fix'); await flush();
  assert.deepEqual(status(), { active: [], pending: [] });
  env.navigator.geolocation.getCurrentPosition(() => {}); await flush();
  env.locationRequests[1].error({ code: 1 }); await flush();
  assert.deepEqual(status(), { active: [], pending: [] }, 'denial does not imply active location use');
  env.navigator.geolocation.getCurrentPosition(() => {}); await flush();
  env.locationRequests[2].success('new fix'); await flush();
  assert.deepEqual(status(), { active: ['location'], pending: [] });
  env.advance(15_001);
  assert.deepEqual(status(), { active: [], pending: [] });
  assert.ok(changes.some(change => change.pending.includes('location')));
});

test('Stop all rejects pending camera, microphone and screen requests immediately and stops every late track', async t => {
  const cases: Array<[string, 'getUserMedia' | 'getDisplayMedia', { video?: boolean; audio?: boolean }, string[]]> = [
    ['camera', 'getUserMedia', { video: true }, ['video']],
    ['microphone', 'getUserMedia', { audio: true }, ['audio']],
    ['camera and microphone', 'getUserMedia', { video: true, audio: true }, ['video', 'audio']],
    ['screen and system audio', 'getDisplayMedia', { video: true, audio: true }, ['video', 'audio']],
  ];
  for (const [name, method, constraints, kinds] of cases) await t.test(name, async () => {
    const native = deferred<unknown>(), env = environment({ [method]: () => native.promise });
    const request = env.navigator.mediaDevices[method](constraints);
    const cancelled = assert.rejects(request, { name: 'AbortError' });
    assert.deepEqual([...env.tracker.status().pending], method === 'getDisplayMedia' ? ['screen']
      : [constraints.video ? 'camera' : null, constraints.audio ? 'microphone' : null].filter(Boolean));
    assert.equal(env.calls, 1, 'native acquisition still starts synchronously');
    assert.equal(env.tracker.stopAll(), 1);
    await cancelled;
    assert.deepEqual([...env.tracker.status().pending], []);
    assert.equal(env.tracker.stopAll(), 0, 'the cancelled request is counted only once');
    const tracks = kinds.map(kind => new env.Track(kind));
    native.resolve(new env.Stream(tracks));
    await flush();
    assert.ok(tracks.every(tr => tr.readyState === 'ended' && tr.stopCalls === 1));
    assert.deepEqual([...env.tracker.status().active], []);
  });
});

test('whole-stream clones, track clones and dynamically added tracks remain covered by Stop all', async () => {
  const env = environment();
  const stream = await env.navigator.mediaDevices.getUserMedia({ video: true, audio: true }) as { clone(): typeof stream; getTracks(): Array<{ clone(): { readyState: string }; readyState: string }>; addRemoteTrack(t: unknown): void };
  const copy = stream.clone(), trackCopy = stream.getTracks()[0].clone();
  const added = new env.Track('audio'); copy.addRemoteTrack(added);
  assert.deepEqual([...env.tracker.status().active], ['camera', 'microphone']);
  assert.equal(env.tracker.stopAll(), 6);
  for (const tr of [...stream.getTracks(), ...copy.getTracks(), trackCopy]) assert.equal(tr.readyState, 'ended');
  const late = new env.Track('video'); copy.addRemoteTrack(late);
  assert.equal(late.readyState, 'ended');
  const afterStop = copy.clone();
  const later = new env.Track('audio'); afterStop.addRemoteTrack(later);
  assert.equal(later.readyState, 'ended', 'a clone of a stopped stream retains the cancellation boundary');
  assert.deepEqual([...env.tracker.status().active], []);
});

test('a cancelled late stream cannot add capture again, while fresh media requests and their clones work', async () => {
  const native = deferred<unknown>(); let first = true;
  const env = environment({
    getDisplayMedia: () => {
      if (first) { first = false; return native.promise; }
      return Promise.resolve(new env.Stream([new env.Track('video'), new env.Track('audio')]));
    },
  });
  const cancelled = assert.rejects(env.navigator.mediaDevices.getDisplayMedia({ video: true }), { name: 'AbortError' });
  env.tracker.stopAll(); await cancelled;
  const old = new env.Stream([new env.Track('video')]); native.resolve(old); await flush();
  const late = new env.Track('audio'); old.addRemoteTrack(late);
  assert.equal(late.readyState, 'ended');
  const fresh = await env.navigator.mediaDevices.getDisplayMedia({ video: true, audio: true }) as InstanceType<typeof env.Stream>;
  const copied = fresh.clone();
  assert.ok([...fresh.getTracks(), ...copied.getTracks()].every(tr => tr.readyState === 'live'));
  assert.deepEqual([...env.tracker.status().active], ['screen']);
  old.addRemoteTrack(fresh.getTracks()[0]);
  assert.equal(fresh.getTracks()[0].readyState, 'live', 'reusing a fresh track in an old stream does not revoke its new acquisition');
  assert.equal(env.tracker.stopAll(), 4);
  assert.ok([...fresh.getTracks(), ...copied.getTracks()].every(tr => tr.readyState === 'ended'));
});

test('Stop all abandons one-shot location callbacks and watch deliveries without blocking new requests', () => {
  const env = environment(), delivered: unknown[] = [], options = { maximumAge: 0 };
  env.navigator.geolocation.getCurrentPosition((value: unknown) => { delivered.push(value); }, (error: unknown) => { delivered.push(error); }, options);
  const watch = env.navigator.geolocation.watchPosition((value: unknown) => { delivered.push(value); }, (error: unknown) => { delivered.push(error); }, options);
  const oldPosition = env.locationRequests[0], oldWatch = env.watchRequests.get(watch)!;
  assert.equal(oldPosition.options, options); assert.equal(oldWatch.options, options);
  assert.equal(env.tracker.stopAll(), 2);
  assert.equal(env.watches.size, 0);
  oldPosition.success('old position'); oldPosition.error('old position failure');
  oldWatch.success('old watch'); oldWatch.error('old watch failure');
  assert.deepEqual([...delivered], []);
  assert.deepEqual([...env.tracker.status().active], []);
  env.navigator.geolocation.getCurrentPosition((value: unknown) => { delivered.push(value); });
  const freshWatch = env.navigator.geolocation.watchPosition((value: unknown) => { delivered.push(value); });
  env.locationRequests[1].success('new position'); env.watchRequests.get(freshWatch)!.success('new watch');
  assert.deepEqual([...delivered], ['new position', 'new watch']);
  assert.equal(env.tracker.stopAll(), 1, 'a finished one-shot read is no longer pending');
});

test('cooperative resources preserve legacy snapshots and expose pending, active and detached state', async () => {
  const env = environment(), snapshots: SensorStatus[] = [];
  const plain = () => JSON.parse(JSON.stringify(env.tracker.status())) as SensorStatus;
  assert.deepEqual(plain(), { active: [], pending: [] });
  env.tracker.onChange(() => snapshots.push(plain()));
  let stopped = 0;
  const handle = env.tracker.register({ kind: 'serial', label: 'Bench meter', stop() { stopped++; } });
  assert.equal(env.calls, 0);
  assert.equal(handle.signal.aborted, false);
  assert.deepEqual(plain().pending, ['serial']);
  assert.equal(plain().resources![0].label, 'Bench meter');
  await flush();
  handle.setState('active'); await flush();
  assert.deepEqual(plain().active, ['serial']);
  const snapshot = env.tracker.status();
  snapshot.resources![0].state = 'failed';
  snapshot.active.push('forged');
  assert.equal(plain().resources![0].state, 'active');
  assert.deepEqual(plain().active, ['serial']);
  handle.unregister(); handle.unregister();
  assert.equal(handle.signal.aborted, true);
  assert.equal(stopped, 1);
  assert.equal(env.tracker.stopAll(), 0);
  handle.setState('active');
  assert.deepEqual(plain(), { active: [], pending: [] });
  await flush();
  assert.deepEqual(snapshots.map(s => s.resources?.[0].state ?? 'removed'), ['pending', 'active', 'removed']);
});

test('Stop all invalidates every custom signal before cleanup and tracks async stopping honestly', async () => {
  const env = environment(), firstDone = deferred(), secondDone = deferred(), order: string[] = [];
  let a!: SensorHandle;
  let b!: SensorHandle;
  a = env.tracker.register({
    kind: 'bluetooth', label: 'Scale', state: 'active',
    stop() {
      assert.equal(a.signal.aborted, true); assert.equal(b.signal.aborted, true);
      a.unregister(); b.unregister();
      order.push('a'); return firstDone.promise;
    },
  });
  b = env.tracker.register({
    kind: 'wake_lock',
    stop() {
      assert.equal(a.signal.aborted, true); assert.equal(b.signal.aborted, true);
      order.push('b'); return secondDone.promise;
    },
  });
  a.signal.addEventListener('abort', () => { a.unregister(); b.unregister(); });
  assert.equal(env.tracker.stopAll(), 2);
  assert.deepEqual(order, ['a', 'b']);
  assert.equal(env.tracker.stopAll(), 0);
  assert.deepEqual([...env.tracker.status().active], []);
  assert.deepEqual([...env.tracker.status().pending], []);
  assert.deepEqual([...env.tracker.status().resources!].map(r => r.state), ['stopping', 'stopping']);
  a.setState('active'); b.setState('failed');
  assert.equal(env.tracker.status().resources![0].state, 'stopping');
  const replacement = env.tracker.register({ kind: 'bluetooth', state: 'active', stop() {} });
  firstDone.resolve(); await flush();
  assert.equal(env.tracker.status().resources!.length, 2);
  secondDone.resolve(); await flush();
  assert.equal(env.tracker.status().resources!.length, 1);
  assert.equal(replacement.signal.aborted, false);
  replacement.unregister();
  assert.equal(env.tracker.status().resources, undefined);
});

test('cooperative stop failures are observed and visible until explicitly acknowledged', async () => {
  for (const asyncFailure of [false, true]) {
    const env = environment();
    let calls = 0;
    const handle = env.tracker.register({
      kind: 'usb', state: 'active',
      stop() {
        calls++;
        if (asyncFailure) return Promise.reject(Error('cannot close'));
        throw Error('cannot close');
      },
    });
    assert.equal(env.tracker.stopAll(), 1);
    await flush();
    assert.equal(env.tracker.status().resources![0].state, 'failed');
    assert.equal(handle.signal.aborted, true);
    assert.equal(env.tracker.stopAll(), 0);
    assert.equal(calls, 1);
    handle.unregister(); handle.unregister();
    assert.equal(env.tracker.status().resources![0].state, 'failed', 'ordinary repeated disposal cannot acknowledge failed cleanup');
    assert.equal(env.tracker.stopAll(), 0);
    handle.unregister({ acknowledgeFailure: true });
    handle.unregister({ acknowledgeFailure: true });
    assert.equal(env.tracker.status().resources, undefined);
    assert.equal(calls, 1);
  }
});
