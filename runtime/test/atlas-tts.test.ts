import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { RUNTIME_FEATURES, RUNTIME_RESOURCES } from '../resources.ts';
import { createSpeechOutput } from '../src/voice/output.ts';
import { createPreferences } from '../src/voice/preferences.ts';
import { AtlasTTS } from '../src/voice/atlas-tts.ts';
import type { StreamingTtsEngine } from '../src/voice/atlas-tts.ts';
import type { VoicePreferences, VoicePreferencesApi } from '../src/voice/types.ts';

const root = resolve(import.meta.dirname, '../..');
const wasmPath = join(root, 'runtime/vendor/atlas-tts/atlas-tts.wasm');

test('vendored atlas-tts.wasm matches pinned RUNTIME_FEATURES digest and instantiates freestanding', async () => {
  const bytes = readFileSync(wasmPath);
  const pinned = RUNTIME_FEATURES.atlasTts.wasm;
  assert.equal(bytes.length, pinned.size);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), pinned.sha256);

  const mod = await WebAssembly.compile(bytes);
  assert.deepEqual(WebAssembly.Module.imports(mod), [], 'atlas-tts.wasm must have zero external imports');
  const instance = await WebAssembly.instantiate(mod, {});
  const exports = instance.exports as Record<string, unknown>;
  for (const name of ['memory', 'blood_alloc', 'blood_free', 'atlas_init', 'atlas_begin', 'atlas_next', 'atlas_free']) {
    assert.ok(name in exports, `missing export ${name}`);
  }

  // Pinned weights & front resources exist in RUNTIME_RESOURCES with matching digests.
  const byName = new Map(RUNTIME_RESOURCES.map(r => [r.name, r]));
  assert.equal(byName.get('atlas-weights.bin')?.sha256, RUNTIME_FEATURES.atlasTts.weights.sha256);
  assert.equal(byName.get('atlas-front.bin')?.sha256, RUNTIME_FEATURES.atlasTts.front.sha256);
});

test('createPreferences accepts browser, fast, and neural voice engines and rejects invalid values', () => {
  const storage = new Map<string, string>();
  const origLocalStorage = (globalThis as Record<string, unknown>).localStorage;
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
  };
  try {
    const prefs = createPreferences('atlas-pref-test');
    assert.equal(prefs.get().voice, 'browser');
    prefs.update({ voice: 'fast' });
    assert.equal(prefs.get().voice, 'fast');
    prefs.update({ voice: 'neural' });
    assert.equal(prefs.get().voice, 'neural');
    assert.throws(() => prefs.update({ voice: 'unknown' as 'fast' }), /voice must be browser, fast or neural/);
    prefs.dispose();
  } finally {
    if (origLocalStorage === undefined) delete (globalThis as Record<string, unknown>).localStorage;
    else (globalThis as Record<string, unknown>).localStorage = origLocalStorage;
  }
});

test('createSpeechOutput supports fast (Atlas TTS) streaming, ducking, interruption, and clean engine switching', async () => {
  const origWindow = (globalThis as Record<string, unknown>).window;
  const origDocument = (globalThis as Record<string, unknown>).document;
  const origNavigator = (globalThis as Record<string, unknown>).navigator;
  const origLocation = (globalThis as Record<string, unknown>).location;
  const origAudioContext = (globalThis as Record<string, unknown>).AudioContext;
  const origWorker = (globalThis as Record<string, unknown>).Worker;

  let disposedAtlas = 0;
  let disposedNeural = 0;
  const scheduledSources: Array<{ startAt: number; stopped: boolean }> = [];
  const gainEvents: Array<{ op: string; value: number }> = [];

  class FakeGainNode {
    gain = {
      value: 1,
      cancelScheduledValues() {},
      setValueAtTime(v: number) { this.value = v; gainEvents.push({ op: 'set', value: v }); },
      linearRampToValueAtTime(v: number) { this.value = v; gainEvents.push({ op: 'ramp', value: v }); },
    };
    connect() {}
  }

  class FakeAudioContext {
    state = 'running';
    currentTime = 0;
    destination = {};
    createGain() { return new FakeGainNode(); }
    async resume() { this.state = 'running'; }
    async close() { this.state = 'closed'; }
    createBuffer(_ch: number, len: number, sr: number) {
      return { length: len, sampleRate: sr, duration: len / sr, copyToChannel() {} };
    }
    createBufferSource() {
      const rec = { startAt: 0, stopped: false };
      scheduledSources.push(rec);
      return {
        buffer: null as unknown,
        onended: null as null | (() => void),
        connect() {},
        disconnect() {},
        start(when = 0) { rec.startAt = when; },
        stop() { rec.stopped = true; },
      };
    }
  }

  const fakeWin = {
    addEventListener() {},
    removeEventListener() {},
    speechSynthesis: undefined,
  };
  const fakeDoc = { addEventListener() {}, removeEventListener() {}, title: 'Atlas Test' };
  (globalThis as Record<string, unknown>).window = fakeWin;
  (globalThis as Record<string, unknown>).document = fakeDoc;
  if (!origNavigator) (globalThis as Record<string, unknown>).navigator = { language: 'en-US' };
  (globalThis as Record<string, unknown>).location = { href: 'https://example.test/page/' };
  (globalThis as Record<string, unknown>).AudioContext = FakeAudioContext;
  (globalThis as Record<string, unknown>).Worker = class {};

  try {
    let prefState: VoicePreferences = {
      audio: true, language: 'en-US', voice: 'browser', wakePhrase: 'Listen computer', wakeMode: 'model',
    };
    const listeners = new Set<(p: VoicePreferences) => void>();
    const prefs: VoicePreferencesApi = {
      get: () => ({ ...prefState }),
      update(patch) {
        prefState = { ...prefState, ...patch };
        for (const l of listeners) l({ ...prefState });
      },
      on(l) { listeners.add(l); return () => listeners.delete(l); },
      dispose() { listeners.clear(); },
    };

    const atlasSpoken: string[] = [];
    const fakeAtlas: StreamingTtsEngine = {
      sampleRate: 24000,
      stream(text, opts) {
        atlasSpoken.push(text);
        let doneResolve!: () => void;
        const done = new Promise<void>(r => { doneResolve = r; });
        return {
          done,
          async *[Symbol.asyncIterator]() {
            try {
              for (let i = 0; i < 3; i++) {
                if (opts?.signal?.aborted) return;
                const pcm = new Float32Array(2048);
                pcm.fill(0.2);
                yield pcm;
                await new Promise(r => setTimeout(r, 8));
              }
            } finally {
              doneResolve();
            }
          },
        };
      },
      dispose() { disposedAtlas++; },
    };

    const fakePhononModule = {
      PhononTTS: {
        async load() {
          return {
            sampleRate: 24000,
            stream() {
              const done = Promise.resolve();
              return { done, async *[Symbol.asyncIterator]() { yield new Float32Array(2400); } };
            },
            dispose() { disposedNeural++; },
          };
        },
      },
    };

    const events: Array<{ type: string; value: Record<string, unknown> }> = [];
    let progressCount = 0;
    const output = createSpeechOutput(
      'https://example.test/runtime/',
      { on: () => () => {}, emit: (type, value) => events.push({ type, value: value as Record<string, unknown> }) },
      prefs,
      async () => fakePhononModule as unknown as typeof import('phonon-tts'),
      undefined,
      async (opts) => {
        opts.onProgress?.({ loaded: 4_500_000, total: 9_696_857, cached: false });
        progressCount++;
        return fakeAtlas;
      },
      'https://example.test/page/',
    );

    await output.enable('fast');
    assert.equal(progressCount, 1);
    assert.equal(output.status.state, 'ready');
    assert.equal(output.status.engine, 'fast');
    assert.equal(output.status.enabled, true);

    const stream = output.beginStream();
    stream.push('Fast CPU voice is ready! ');
    stream.push('Streaming the second sentence now.');
    await new Promise(r => setTimeout(r, 30));

    assert.ok(atlasSpoken.length >= 1, 'AtlasTTS should have started synthesizing the first clause');
    assert.ok(scheduledSources.length >= 1, 'AudioBufferSourceNode chunks should be scheduled at 24 kHz');
    assert.equal(output.speaking, true);

    output.setDucking(true);
    assert.ok(gainEvents.some(e => e.op === 'ramp' && Math.abs(e.value - 0.22) < 1e-6));

    output.interrupt();
    assert.equal(output.speaking, false);
    assert.ok(events.some(e => e.type === 'tts_speaking' && e.value.interrupted === true));

    // Switching from fast -> neural must dispose AtlasTTS cleanly.
    await output.enable('neural');
    assert.equal(disposedAtlas, 1);
    assert.equal(output.status.engine, 'neural');
    assert.equal(output.status.state, 'ready');

    output.dispose();
    assert.equal(disposedNeural, 1);
  } finally {
    (globalThis as Record<string, unknown>).window = origWindow;
    (globalThis as Record<string, unknown>).document = origDocument;
    if (!origNavigator) delete (globalThis as Record<string, unknown>).navigator;
    (globalThis as Record<string, unknown>).location = origLocation;
    (globalThis as Record<string, unknown>).AudioContext = origAudioContext;
    (globalThis as Record<string, unknown>).Worker = origWorker;
  }
});

test('AtlasTTS worker client handles streaming chunks, mid-utterance abort, and dispose', async () => {
  const origWorker = (globalThis as Record<string, unknown>).Worker;
  const origLocation = (globalThis as Record<string, unknown>).location;
  const posted: Array<Record<string, unknown>> = [];
  let terminated = false;

  class MockWorker {
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onerror: ((ev: { message?: string }) => void) | null = null;
    postMessage(msg: Record<string, unknown>) {
      posted.push(msg);
      if (msg.type === 'init') {
        queueMicrotask(() => {
          this.onmessage?.({ data: { type: 'progress', id: msg.id, loaded: 5_000_000, total: 9_696_857, cached: false } });
          this.onmessage?.({ data: { type: 'ready', id: msg.id, sampleRate: 24000 } });
        });
      } else if (msg.type === 'synthesize') {
        const id = msg.id;
        queueMicrotask(() => {
          this.onmessage?.({ data: { type: 'chunk', id, pcm: new Float32Array([0.1, -0.1, 0.2, -0.2]) } });
        });
      }
    }
    terminate() { terminated = true; }
  }

  (globalThis as Record<string, unknown>).Worker = MockWorker;
  (globalThis as Record<string, unknown>).location = { href: 'https://example.test/page/' };
  try {
    const progress: number[] = [];
    const tts = await AtlasTTS.load({
      runtimeBase: 'https://example.test/runtime/',
      pageBase: 'https://example.test/page/',
      onProgress: p => progress.push(p.loaded),
    });
    assert.equal(tts.sampleRate, 24000);
    assert.deepEqual(progress, [5_000_000]);

    const ac = new AbortController();
    const s = tts.stream('Hello world.', { signal: ac.signal });
    const iter = s[Symbol.asyncIterator]();
    const first = await iter.next();
    assert.equal(first.done, false);
    assert.equal(first.value.length, 4);

    ac.abort();
    assert.ok(posted.some(m => m.type === 'cancel'));
    await assert.rejects(() => iter.next(), { name: 'AbortError' });

    tts.dispose();
    assert.equal(terminated, true);
  } finally {
    (globalThis as Record<string, unknown>).Worker = origWorker;
    (globalThis as Record<string, unknown>).location = origLocation;
  }
});

test('vendored atlas-tts.wasm synthesizes real 24 kHz speech when local data cache is present', async (t) => {
  const weightsPath = '/tmp/atlas-spike/data/weights.bin';
  const frontPath = '/tmp/atlas-spike/data/front.bin';
  if (!existsSync(weightsPath) || !existsSync(frontPath)) {
    t.skip('Local atlas-tts weights cache not present');
    return;
  }
  const wasmBytes = readFileSync(wasmPath);
  const weights = readFileSync(weightsPath);
  const front = readFileSync(frontPath);
  const sizes = Buffer.from('c 128\ntext 3\ntext_ff 256\nsteps 4\nff 384\nkernel 7\npredictor 96\n', 'utf8');

  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const e = instance.exports as unknown as {
    memory: WebAssembly.Memory;
    __wasm_call_ctors?: () => void;
    blood_alloc(n: number, a: number): number;
    blood_free(p: number, n: number): void;
    atlas_init(wp: number, wl: number, sp: number, sl: number, fp: number, fl: number): bigint;
    atlas_begin(h: bigint, tp: number, tl: number): number;
    atlas_next(h: bigint, op: number, oc: number): number;
    atlas_free(h: bigint): number;
  };
  e.__wasm_call_ctors?.();
  const copyIn = (buf: Uint8Array) => {
    const p = e.blood_alloc(buf.byteLength, 16) >>> 0;
    new Uint8Array(e.memory.buffer, p, buf.byteLength).set(buf);
    return p;
  };
  const pW = copyIn(weights), pS = copyIn(sizes), pF = copyIn(front);
  const h = e.atlas_init(pW, weights.byteLength, pS, sizes.byteLength, pF, front.byteLength);
  e.blood_free(pW, weights.byteLength);
  e.blood_free(pS, sizes.byteLength);
  e.blood_free(pF, front.byteLength);
  assert.notEqual(h, 0n);

  const text = Buffer.from("Hi, I'm ready when you are.", 'utf8');
  const pT = copyIn(text);
  const sents = e.atlas_begin(h, pT, text.byteLength) >>> 0;
  e.blood_free(pT, text.byteLength);
  assert.equal(sents, 1);

  const pOut = e.blood_alloc(8192 * 4, 16) >>> 0;
  let total = 0;
  let energy = 0;
  for (;;) {
    const n = e.atlas_next(h, pOut, 8192) >>> 0;
    if (n === 0) break;
    const pcm = new Float32Array(e.memory.buffer, pOut, n);
    for (let i = 0; i < n; i++) energy += pcm[i]! * pcm[i]!;
    total += n;
  }
  e.blood_free(pOut, 8192 * 4);
  e.atlas_free(h);
  assert.equal(total, 52992);
  assert.ok(Math.sqrt(energy / total) > 0.05, 'synthesized audio must be non-silent speech');
});
