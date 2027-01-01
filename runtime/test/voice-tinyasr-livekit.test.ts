import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { createHash, webcrypto } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { build } from '../../scripts/lib/esbuild.ts';
import { RUNTIME_FEATURES, TINYASR_PACK_CATALOG, WAKEWORD_MODEL_CATALOG } from '../resources.ts';

const workerBundle = await build({
  entryPoints: [new URL('../src/voice/worker.ts', import.meta.url).pathname],
  bundle: true, format: 'iife', platform: 'browser', write: false,
});
const wakeWorkerBundle = await build({
  entryPoints: [new URL('../src/voice/wakeword-worker.ts', import.meta.url).pathname],
  bundle: true, format: 'iife', platform: 'browser', write: false,
});
const voiceBundle = await build({
  entryPoints: [new URL('../src/voice/index.ts', import.meta.url).pathname],
  bundle: true, format: 'iife', globalName: 'Voice', platform: 'browser', write: false,
});

const digest = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

test('TinyASR catalog covers 37 pinned packs and page config restricts packs & custom URLs', async () => {
  assert.ok(TINYASR_PACK_CATALOG.length >= 37);
  assert.equal(WAKEWORD_MODEL_CATALOG.length, 2);
  assert.deepEqual(WAKEWORD_MODEL_CATALOG.map(m => m.id), ['hey_jarvis', 'hey_livekit']);

  const ctx: Record<string, unknown> = {
    window: Object.assign(new EventTarget(), { setTimeout, clearTimeout }),
    document: Object.assign(new EventTarget(), { visibilityState: 'visible' }),
    navigator: { language: 'en-US' },
    location: { href: 'https://app.test/page/' },
    URL, DOMException, AbortController, setTimeout, clearTimeout,
  };
  runInNewContext(voiceBundle.outputFiles[0].text, ctx);
  const Voice = (ctx as typeof ctx & { Voice: typeof import('../src/voice/index.ts') }).Voice;

  assert.equal(Voice.resolveTinyAsrPack('en-US')?.pack.id, 'en-es-it-pt');
  assert.equal(Voice.resolveTinyAsrPack('de-DE')?.pack.id, 'fr-de');
  assert.equal(Voice.resolveTinyAsrPack('ja-JP')?.pack.id, 'ja');
  assert.equal(Voice.resolveTinyAsrPack('zh-TW')?.language, 'zh-Hant');
  assert.equal(Voice.resolveTinyAsrPack('zh-CN')?.language, 'zh-Hans');
  assert.equal(Voice.resolveTinyAsrPack('nb-NO')?.language, 'no-Bokmål');

  // Page-configured pack subset restricts allowed packs
  assert.equal(Voice.resolveTinyAsrPack('ja-JP', { tinyasrPacks: ['en-es-it-pt', 'fr-de'] }), null);
  assert.equal(Voice.resolveTinyAsrPack('de-DE', { tinyasrPacks: ['en-es-it-pt', 'fr-de'] })?.pack.id, 'fr-de');

  // Custom LiveKit WakeWord 2 model merges cleanly into menu listing
  const models = Voice.listWakeWordModels({
    wake: {
      customModels: [{
        id: 'hey_tendril',
        label: 'Hey Tendril',
        phrase: 'Hey Tendril',
        url: './assets/hey_tendril.onnx',
        sha256: 'a'.repeat(64),
        size: 7_406_178,
      }],
    },
  });
  assert.deepEqual(Array.from(models, m => m.id), ['hey_jarvis', 'hey_livekit', 'hey_tendril']);
  assert.equal(models.at(-1)?.builtin, false);
});

test('TinyASR worker verifies SHA-256, decompresses gzip packs, applies context biasing, and streams EOU partials', async () => {
  const wasmBytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
  const vadRaw = new Uint8Array([1, 2, 3, 4]);
  const vadGz = new Uint8Array(gzipSync(vadRaw));
  const packRaw = new Uint8Array([9, 8, 7, 6]);
  const packGz = new Uint8Array(gzipSync(packRaw));

  const assets = new Map<string, Uint8Array>([
    ['https://speech.test/tinyasr.wasm', wasmBytes],
    ['https://speech.test/silero_vad.onnx.gz', vadGz],
    ['https://speech.test/en-es-it-pt.tzf.gz', packGz],
  ]);

  const memory = new WebAssembly.Memory({ initial: 4 });
  let nextPtr = 1024;
  const mem = () => new Uint8Array(memory.buffer);
  const readStr = (ptr: number) => {
    if (!ptr) return '';
    const m = mem();
    let e = ptr;
    while (m[e]) e++;
    return new TextDecoder().decode(m.subarray(ptr, e));
  };
  const align16 = (n: number) => (n + 15) & ~15;
  const writeStr = (text: string) => {
    const bytes = new TextEncoder().encode(`${text}\0`);
    const p = align16(nextPtr); nextPtr = align16(p + bytes.length + 16);
    mem().set(bytes, p);
    return p;
  };
  const capturedContext: Array<{ title: string; desc: string; cap: string }> = [];
  const fakeExports = {
    memory,
    tinyasr_version: () => 10,
    tinyasr_alloc: (n: number) => { const p = align16(nextPtr); nextPtr = align16(p + Math.max(16, n + 16)); return p; },
    tinyasr_dealloc: () => {},
    tinyasr_clock: () => 1,
    tinyasr_load: () => 42,
    tinyasr_free: () => {},
    tinyasr_lang_count: () => 2,
    tinyasr_lang: (_m: number, i: number) => writeStr(i === 0 ? 'en' : 'es'),
    tinyasr_session_new: () => 77,
    tinyasr_session_set_context: (_s: number, t: number, d: number, c: number) => {
      capturedContext.push({ title: readStr(t), desc: readStr(d), cap: readStr(c) });
    },
    tinyasr_session_push: () => writeStr(JSON.stringify([
      { type: 'commit', words: [{ text: 'Check' }, { text: 'Chronolog' }] },
      { type: 'partial', open: [{ text: 'now' }], tail: [{ text: '.', join: true }] },
      { type: 'eou', at: 1.8, p: 0.92 },
    ])),
    tinyasr_session_finish: () => writeStr(JSON.stringify([
      { type: 'commit', words: [{ text: 'now' }, { text: '.', join: true }] },
    ])),
    tinyasr_session_free: () => {},
    tinyasr_file_new: () => 88,
    tinyasr_file_set_context: () => {},
    tinyasr_file_push: () => {},
    tinyasr_file_finish: () => {},
    tinyasr_file_next: (() => {
      let called = false;
      return () => {
        if (called) return 0;
        called = true;
        return writeStr(JSON.stringify([{ text: 'Hello' }, { text: 'world' }, { text: '!', join: true }]));
      };
    })(),
    tinyasr_file_free: () => {},
  };

  const messages: Array<Record<string, unknown>> = [];
  const selfObj: {
    location: { href: string };
    postMessage(msg: Record<string, unknown>): void;
    onmessage?: (ev: { data: Record<string, unknown> }) => Promise<void> | void;
  } = {
    location: { href: 'https://speech.test/voice-worker.js' },
    postMessage: msg => messages.push(structuredClone(msg)),
  };

  runInNewContext(workerBundle.outputFiles[0].text, {
    self: selfObj,
    crypto: webcrypto,
    URL, Blob, Response, TextEncoder, TextDecoder, DecompressionStream,
    ArrayBuffer, Uint8Array, Float32Array, Set, Map, performance,
    WebAssembly: {
      Memory: WebAssembly.Memory,
      validate: () => false,
      compile: async () => ({}),
      instantiate: async () => ({ exports: fakeExports }),
    },
    fetch: async (url: string) => {
      const bytes = assets.get(url);
      if (!bytes) return new Response(null, { status: 404 });
      return new Response(new Uint8Array(bytes), { headers: { 'Content-Length': String(bytes.byteLength) } });
    },
  });

  await selfObj.onmessage?.({
    data: {
      id: 1,
      action: 'init-tinyasr',
      tinyasr: {
        model: 'telegram-tinyasr-v10',
        wasm: 'https://speech.test/tinyasr.wasm',
        wasm_sha256: digest(wasmBytes),
        wasm_size: wasmBytes.byteLength,
        vad: 'https://speech.test/silero_vad.onnx.gz',
        vad_sha256: digest(vadGz),
        vad_size: vadGz.byteLength,
        pack: {
          id: 'en-es-it-pt',
          name: 'English, Spanish, Italian, Portuguese',
          language: 'en',
          url: 'https://speech.test/en-es-it-pt.tzf.gz',
          sha256: digest(packGz),
          size: packGz.byteLength,
        },
      },
    },
  });
  assert.deepEqual(messages.at(-1), { id: 1, ready: true, streaming: true, engine: 'tinyasr' });

  await selfObj.onmessage?.({
    data: {
      id: 2,
      action: 'stream-start',
      sessionId: 's1',
      language: 'en',
      context: { title: 'Project Hub', terms: ['@review-pilot', 'Chronolog'] },
    },
  });
  assert.equal(capturedContext.length, 1);
  assert.equal(capturedContext[0]?.title, 'Project Hub');
  assert.match(capturedContext[0]?.desc ?? '', /@review-pilot/);

  const chunk = new Float32Array(1600).fill(0.1);
  await selfObj.onmessage?.({ data: { id: 3, action: 'stream-chunk', sessionId: 's1', samples: chunk.buffer } });
  const partialMsg = messages.at(-1)!;
  assert.equal(partialMsg.confirmed, 'Check Chronolog');
  assert.equal(partialMsg.pending, 'now.');
  assert.equal(partialMsg.text, 'Check Chronolog now.');
  assert.equal(partialMsg.eouProbability, 0.92);

  await selfObj.onmessage?.({ data: { id: 4, action: 'stream-stop', sessionId: 's1' } });
  assert.equal(messages.at(-1)?.text, 'Check Chronolog now.');

  await selfObj.onmessage?.({ data: { id: 5, action: 'transcribe', language: 'en', samples: new Float32Array(1600).buffer } });
  assert.equal(messages.at(-1)?.text, 'Hello world!');
});

test('LiveKit WakeWord 2 worker verifies ORT + ONNX SHA-256, warms up 25 frames, rejects v1 models, and debounces detections', async () => {
  const ortScript = new TextEncoder().encode('/* ort.wasm.min.js */');
  const ortGlue = new TextEncoder().encode('/* ort-wasm-simd-threaded.mjs */');
  const ortWasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
  const modelBytes = new Uint8Array([10, 20, 30, 40]);

  function makeWakeEnv({ includeChunkInput = true, tamperModelHash = false, scoreOnStep = () => 0.1 }: {
    includeChunkInput?: boolean;
    tamperModelHash?: boolean;
    scoreOnStep?: (stepIndex: number) => number;
  } = {}) {
    const assets = new Map<string, Uint8Array>([
      ['https://wake.test/ort.wasm.min.js', ortScript],
      ['https://wake.test/ort-wasm-simd-threaded.mjs', ortGlue],
      ['https://wake.test/ort-wasm-simd-threaded.wasm', ortWasm],
      ['https://wake.test/hey_jarvis.onnx', modelBytes],
    ]);
    const messages: Array<Record<string, unknown>> = [];
    const imports: string[] = [];
    let steps = 0;
    let nowMs = 10_000;

    class FakeTensor {
      type: string;
      data: Float32Array | BigInt64Array;
      dims: readonly number[];
      constructor(type: string, data: Float32Array | BigInt64Array, dims: readonly number[]) {
        this.type = type; this.data = data; this.dims = dims;
      }
    }

    const fakeOrt = {
      env: { wasm: {} as Record<string, unknown> },
      Tensor: FakeTensor,
      InferenceSession: {
        async create() {
          return {
            inputNames: includeChunkInput ? ['chunk', 'h0'] : ['embeddings'],
            outputNames: ['score', 'h0_out'],
            inputMetadata: includeChunkInput
              ? [
                  { name: 'chunk', isTensor: true, type: 'float32', shape: [1, 1280] },
                  { name: 'h0', isTensor: true, type: 'float32', shape: [1, 4] },
                ]
              : [{ name: 'embeddings', isTensor: true, type: 'float32', shape: [1, 16, 96] }],
            async run() {
              const score = scoreOnStep(++steps);
              return {
                score: new FakeTensor('float32', new Float32Array([score]), [1]),
                h0_out: new FakeTensor('float32', new Float32Array(4), [1, 4]),
              };
            },
            async release() {},
          };
        },
      },
    };

    class WorkerURL extends URL {
      static override createObjectURL() { return 'blob:verified-ort'; }
      static override revokeObjectURL() {}
    }

    const selfObj: {
      location: { href: string };
      ort?: typeof fakeOrt;
      postMessage(msg: Record<string, unknown>): void;
      importScripts(url: string): void;
      onmessage?: (ev: { data: Record<string, unknown> }) => Promise<void> | void;
    } = {
      location: { href: 'https://wake.test/voice-wakeword-worker.js' },
      postMessage: msg => messages.push(structuredClone(msg)),
      importScripts(url) { imports.push(url); selfObj.ort = fakeOrt; },
    };

    runInNewContext(wakeWorkerBundle.outputFiles[0].text, {
      self: selfObj,
      crypto: webcrypto,
      URL: WorkerURL,
      Blob, Response, ArrayBuffer, Uint8Array, Float32Array, BigInt64Array,
      performance: { now: () => nowMs },
      fetch: async (url: string) => {
        const bytes = assets.get(url)!;
        return new Response(new Uint8Array(bytes), { headers: { 'Content-Length': String(bytes.byteLength) } });
      },
    });

    const initPayload = {
      id: 1,
      action: 'init',
      ort: {
        script: 'https://wake.test/ort.wasm.min.js', script_sha256: digest(ortScript), script_size: ortScript.byteLength,
        glue: 'https://wake.test/ort-wasm-simd-threaded.mjs', glue_sha256: digest(ortGlue), glue_size: ortGlue.byteLength,
        wasm: 'https://wake.test/ort-wasm-simd-threaded.wasm', wasm_sha256: digest(ortWasm), wasm_size: ortWasm.byteLength,
      },
      model: {
        id: 'hey_jarvis', label: 'Hey Jarvis', phrase: 'Hey Jarvis',
        url: 'https://wake.test/hey_jarvis.onnx',
        sha256: tamperModelHash ? '0'.repeat(64) : digest(modelBytes),
        size: modelBytes.byteLength,
        threshold: 0.5,
        debounceSec: 2.0,
      },
    };

    return {
      messages, imports, fakeOrt,
      get steps() { return steps; },
      advanceMs(ms: number) { nowMs += ms; },
      async send(data: Record<string, unknown>) { await selfObj.onmessage?.({ data }); return messages.at(-1)!; },
      initPayload,
    };
  }

  // 1. Tampered model hash is refused before InferenceSession.create
  const tampered = makeWakeEnv({ tamperModelHash: true });
  const tamperedRes = await tampered.send(tampered.initPayload);
  assert.match(String(tamperedRes.error ?? ''), /hash mismatch/);

  // 2. Legacy v1 openWakeWord model (missing `chunk`) is explicitly rejected
  const v1 = makeWakeEnv({ includeChunkInput: false });
  const v1Res = await v1.send(v1.initPayload);
  assert.match(String(v1Res.error ?? ''), /not a LiveKit WakeWord 2 streaming model/);

  // 3. Valid v2 model warms up 25 frames, sets single-threaded ORT WASM, detects at threshold, and debounces for 2s
  const env = makeWakeEnv({ scoreOnStep: step => (step >= 26 ? 0.91 : 0.01) });
  const initRes = await env.send(env.initPayload);
  assert.deepEqual(initRes, { id: 1, ready: true, modelId: 'hey_jarvis', label: 'Hey Jarvis', phrase: 'Hey Jarvis' });
  assert.equal(env.steps, 25, '25-frame silence warmup runs on init');
  assert.equal(env.fakeOrt.env.wasm.numThreads, 1);

  const f1 = await env.send({ id: 2, action: 'frame', samples: new Float32Array(1280).fill(0.1).buffer });
  assert.equal(f1.detected, true);
  assert.equal(f1.modelId, 'hey_jarvis');

  // Immediate second high-score frame within 2s debounce window must NOT double-fire
  env.advanceMs(500);
  const f2 = await env.send({ id: 3, action: 'frame', samples: new Float32Array(1280).fill(0.1).buffer });
  assert.equal(f2.detected, false);

  // After 2.0s debounce expires, detection fires again
  env.advanceMs(1_600);
  const f3 = await env.send({ id: 4, action: 'frame', samples: new Float32Array(1280).fill(0.1).buffer });
  assert.equal(f3.detected, true);
});

test('RUNTIME_FEATURES exposes pinned TinyASR and LiveKit WakeWord 2 metadata', () => {
  assert.equal(RUNTIME_FEATURES.tinyasr.model, 'telegram-tinyasr-v10');
  assert.equal(RUNTIME_FEATURES.tinyasr.default_pack, 'en-es-it-pt');
  assert.equal(RUNTIME_FEATURES.wakeword.engine, 'livekit-wakeword-v2');
  assert.equal(RUNTIME_FEATURES.wakeword.version, '2.2.0');
  assert.equal(RUNTIME_FEATURES.wakeword.models.length, 2);
});
