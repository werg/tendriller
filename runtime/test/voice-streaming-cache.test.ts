import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { createHash, webcrypto } from 'node:crypto';
import { build } from '../../scripts/lib/esbuild.ts';
import { RUNTIME_FEATURES } from '../resources.ts';

interface Handlers {
  onmessage?: (event: { data: unknown }) => void;
}

const workerBundle = await build({
  entryPoints: [new URL('../src/voice/worker.ts', import.meta.url).pathname],
  bundle: true, format: 'iife', platform: 'browser', write: false,
});

const voiceBundle = await build({
  entryPoints: [new URL('../src/voice/index.ts', import.meta.url).pathname],
  bundle: true, format: 'iife', globalName: 'Voice', platform: 'browser', write: false,
});

const digest = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

interface MemoryCache {
  buckets: Map<string, Map<string, Response>>;
  open(name: string): Promise<{
    match(key: string): Promise<Response | undefined>;
    put(key: string, response: Response): Promise<void>;
    delete(key: string): Promise<boolean>;
  }>;
}

function makeMemoryCaches(): MemoryCache {
  const buckets = new Map<string, Map<string, Response>>();
  return {
    buckets,
    async open(name) {
      let store = buckets.get(name);
      if (!store) { store = new Map(); buckets.set(name, store); }
      return {
        async match(key) { const hit = store!.get(String(key)); return hit ? hit.clone() : undefined; },
        async put(key, response) { store!.set(String(key), response.clone()); },
        async delete(key) { return store!.delete(String(key)); },
      };
    },
  };
}

interface WorkerMsg {
  id: number;
  progress?: unknown;
  ready?: boolean;
  streaming?: boolean;
  native?: boolean;
  confirmed?: string;
  pending?: string;
  text?: string;
  cancelled?: boolean;
}

function makeWorkerEnv({ caches, nativeStream = true }: { caches?: MemoryCache; nativeStream?: boolean } = {}) {
  const assets = new Map<string, Uint8Array>([
    ['https://speech.test/engine.js', new TextEncoder().encode('/* verified fixture code */')],
    ['https://speech.test/engine.wasm', new Uint8Array([0, 97, 115, 109])],
    ['https://speech.test/model.bin', new Uint8Array([1, 3, 7, 9, 11, 13])],
  ]);
  const messages: WorkerMsg[] = [];
  const reads: string[] = [];
  let serial = 0;
  let chunkIndex = 0;
  const streamOutputs = [
    { text: '', pending: 'hello' },
    { text: 'hello', pending: 'world' },
  ];
  const engine = {
    HEAPU8: new Uint8Array(2_000_000),
    _malloc(size: number) { const ptr = serial + 128; serial = ptr + size; return ptr; },
    _free() {},
    _cactus_load() { return 0; },
    ...(nativeStream ? { _cactus_stream_transcribe_process() { return 0; }, _cactus_stream_transcribe_stop() { return 0; } } : {}),
    lastPayload: '',
    ccall(name: string) {
      if (name === 'cactus_stream_transcribe_process') {
        const next = streamOutputs[Math.min(chunkIndex++, streamOutputs.length - 1)];
        this.lastPayload = JSON.stringify(next);
        return next.text ? 1 : 0;
      }
      if (name === 'cactus_stream_transcribe_stop') {
        this.lastPayload = JSON.stringify({ text: 'world', pending: '' });
        chunkIndex = 0;
        return 1;
      }
      this.lastPayload = JSON.stringify({ text: 'batch fallback result' });
      return 0;
    },
    UTF8ToString() { return this.lastPayload; },
  };
  class WorkerURL extends URL {
    static override createObjectURL() { return 'blob:verified-fixture'; }
    static override revokeObjectURL() {}
  }
  const self: {
    location: { href: string };
    caches?: MemoryCache;
    postMessage(message: WorkerMsg): void;
    importScripts(): void;
    onmessage?: (event: { data: Record<string, unknown> }) => Promise<void> | void;
  } = {
    location: { href: 'https://speech.test/worker.js' },
    caches,
    postMessage: message => { messages.push(structuredClone(message)); },
    importScripts() {},
  };
  runInNewContext(workerBundle.outputFiles[0].text, {
    self, crypto: webcrypto, URL: WorkerURL, Blob, Response, ArrayBuffer, Uint8Array, Float32Array, Set,
    fetch: async (url: string) => {
      reads.push(url);
      const bytes = assets.get(url)!;
      return new Response(new Uint8Array(bytes), { headers: { 'Content-Length': String(bytes.byteLength) } });
    },
    createCactus: async () => engine,
  });
  const config = {
    engine: {
      script: 'https://speech.test/engine.js', script_sha256: digest(assets.get('https://speech.test/engine.js')!),
      script_size: assets.get('https://speech.test/engine.js')!.byteLength,
      wasm: 'https://speech.test/engine.wasm', wasm_sha256: digest(assets.get('https://speech.test/engine.wasm')!), wasm_size: 4,
    },
    modelUrl: 'https://speech.test/model.bin', modelSha256: digest(assets.get('https://speech.test/model.bin')!), modelSize: 6,
  };
  let reqId = 0;
  return {
    messages, reads,
    async call(data: Record<string, unknown>): Promise<WorkerMsg> {
      const id = ++reqId;
      await self.onmessage?.({ data: { id, ...data } });
      return messages.findLast(m => m.id === id && !m.progress)!;
    },
    init() { return this.call({ action: 'init', ...config }); },
  };
}

test('dedicated tendril-models-v1 cache serves second cold worker with zero network requests and evicts tampered entries', async () => {
  const caches = makeMemoryCaches();

  const w1 = makeWorkerEnv({ caches });
  const r1 = await w1.init();
  assert.equal(r1.ready, true);
  assert.equal(r1.streaming, true);
  assert.equal(w1.reads.length, 3, 'cold start downloads all 3 verified assets once');
  assert.equal(caches.buckets.get('tendril-models-v1')!.size, 3, 'all 3 assets stored in tendril-models-v1');

  const w2 = makeWorkerEnv({ caches });
  const r2 = await w2.init();
  assert.equal(r2.ready, true);
  assert.equal(w2.reads.length, 0, 'warm start loads verified assets from tendril-models-v1 with 0 network requests');

  const store = caches.buckets.get('tendril-models-v1')!;
  const firstKey = [...store.keys()][0];
  store.set(firstKey, new Response(new Uint8Array([9, 9, 9, 9, 9, 9])));

  const w3 = makeWorkerEnv({ caches });
  const r3 = await w3.init();
  assert.equal(r3.ready, true);
  assert.equal(w3.reads.length, 1, 'only the corrupted asset is re-fetched');
});

test('worker streaming protocol emits progressive confirmed + pending partials and flushes final text', async () => {
  const env = makeWorkerEnv({ nativeStream: true });
  await env.init();

  const started = await env.call({ action: 'stream-start', sessionId: 's1', language: 'en' });
  assert.equal(started.streaming, true);
  assert.equal(started.native, true);

  const p1 = await env.call({ action: 'stream-chunk', sessionId: 's1', samples: new Float32Array(8000).fill(0.1).buffer });
  assert.deepEqual({ confirmed: p1.confirmed, pending: p1.pending, text: p1.text }, { confirmed: '', pending: 'hello', text: 'hello' });

  const p2 = await env.call({ action: 'stream-chunk', sessionId: 's1', samples: new Float32Array(8000).fill(0.1).buffer });
  assert.deepEqual({ confirmed: p2.confirmed, pending: p2.pending, text: p2.text }, { confirmed: 'hello', pending: 'world', text: 'hello world' });

  const final = await env.call({ action: 'stream-stop', sessionId: 's1' });
  assert.equal(final.text, 'hello world');

  await env.call({ action: 'stream-start', sessionId: 's2', language: 'en' });
  const cancelled = await env.call({ action: 'stream-cancel', sessionId: 's2' });
  assert.equal(cancelled.cancelled, true);
});

test('dictate() streams live partials and final events over AsyncIterable<TranscriptEvent>', async () => {
  const workers: FakeWorker[] = [];
  const workletNodes: FakeAudioWorkletNode[] = [];
  class FakeWorker {
    messages: Array<{ id: number; action: string; sessionId?: string }> = [];
    constructor() { workers.push(this); }
    postMessage(message: { id: number; action: string; sessionId?: string }) {
      this.messages.push(message);
      if (message.action === 'init' || message.action === 'init-tinyasr') {
        queueMicrotask(() => (this as Handlers).onmessage?.({ data: { id: message.id, ready: true, streaming: true } }));
      } else if (message.action === 'stream-start') {
        queueMicrotask(() => (this as Handlers).onmessage?.({ data: { id: message.id, sessionId: message.sessionId, streaming: true, native: true } }));
      } else if (message.action === 'stream-chunk') {
        queueMicrotask(() => (this as Handlers).onmessage?.({ data: { id: message.id, sessionId: message.sessionId, confirmed: 'hello', pending: 'there', text: 'hello there' } }));
      } else if (message.action === 'stream-stop') {
        queueMicrotask(() => (this as Handlers).onmessage?.({ data: { id: message.id, sessionId: message.sessionId, text: 'hello there' } }));
      }
    }
    terminate() {}
  }
  class FakeAudioWorkletNode {
    port = {
      onmessage: null as ((event: { data: unknown }) => void) | null,
      postMessage: (msg: { type?: string; enabled?: boolean; sequence?: number }) => {
        if (msg?.type === 'capture' && msg.enabled === false) {
          queueMicrotask(() => this.port.onmessage?.({ data: { type: 'capture-flushed', sequence: msg.sequence } }));
        }
      },
    };
    constructor() { workletNodes.push(this); }
    connect() {}
    disconnect() {}
    emitPcm(len: number) {
      const samples = new Float32Array(len).fill(0.2);
      this.port.onmessage?.({ data: { type: 'pcm', samples: samples.buffer } });
    }
  }
  class FakeAudioContext {
    state = 'running';
    destination = {};
    audioWorklet = { addModule: async () => {} };
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    async resume() {}
    async close() {}
  }
  const track = Object.assign(new EventTarget(), { readyState: 'live', stop() { this.readyState = 'ended'; } });
  const win = Object.assign(new EventTarget(), { Worker: FakeWorker, AudioContext: FakeAudioContext, AudioWorkletNode: FakeAudioWorkletNode, setTimeout, clearTimeout });
  const SPEECH_DOWNLOAD_BYTES = RUNTIME_FEATURES.speech.total_size;
  const storage = new Map<string, string>();
  const ctx: Record<string, unknown> = {
    window: win,
    document: Object.assign(new EventTarget(), { visibilityState: 'visible' }),
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) },
    navigator: {
      language: 'en-US',
      locks: { request: async (_n: string, optsOrFn: unknown, fn?: (lock: object) => unknown) => (typeof optsOrFn === 'function' ? optsOrFn({}) : fn!({})) },
      mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) },
    },
    location: { href: 'https://example.test/s/demo/' },
    Worker: FakeWorker, AudioContext: FakeAudioContext, AudioWorkletNode: FakeAudioWorkletNode,
    URL, Blob, Event, EventTarget, DOMException, AbortController, Float32Array, queueMicrotask, setTimeout, clearTimeout,
    fetch: async () => ({ ok: true, json: async () => ({ features: { ...RUNTIME_FEATURES, speech: { ...RUNTIME_FEATURES.speech, total_size: SPEECH_DOWNLOAD_BYTES } } }) }),
  };
  runInNewContext(voiceBundle.outputFiles[0].text, ctx);
  const loaded = ctx as typeof ctx & { Voice: typeof import('../src/voice/index.ts') };

  const runtime = {
    identity: { page: 'demo', base: 'https://example.test/s/demo/' },
    assetUrl: (path: string) => `https://example.test/_tendril/runtime/r1/${path}`,
    on: () => () => {},
  };

  const session = loaded.Voice.dictate(runtime as unknown as Parameters<typeof loaded.Voice.dictate>[0], { language: 'en-US' });
  const events: Array<{ type?: string; state?: string; text?: string }> = [];
  const consumer = (async () => {
    for await (const ev of session) {
      events.push(ev as { type?: string; state?: string; text?: string });
      if (ev.type === 'status' && ev.state === 'listening') {
        workletNodes[0].emitPcm(8000);
      }
      if (ev.type === 'partial') {
        session.stop();
      }
    }
  })();

  await consumer;
  assert.equal(workers.length, 1);
  assert.ok(events.some(e => e.type === 'partial' && e.text === 'hello there'), 'emits live partial before stop');
  assert.ok(events.some(e => e.type === 'final' && e.text === 'hello there'), 'emits final transcript');
});
