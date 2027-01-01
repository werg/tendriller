import test from 'node:test';
import { fake } from '../../scripts/test/helpers/fake.ts';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from '../../scripts/lib/esbuild.ts';
import { RUNTIME_FEATURES } from '../resources.ts';

interface Handlers {
  onmessage?: (event: { data: unknown }) => void;
  onstop?: () => void;
  ondataavailable?: (event: { data: Blob }) => void;
}

const built = await build({
  stdin: {
    contents: `
      export * from './runtime/src/voice/shared-worker.ts';
      export * from './runtime/src/voice/capture.ts';
      export * from './runtime/src/voice/dictation.ts';
    `,
    resolveDir: new URL('../..', import.meta.url).pathname,
    loader: 'ts',
  },
  bundle: true,
  format: 'iife',
  globalName: 'VoiceDictation',
  platform: 'browser',
  write: false,
});

const tick = async (): Promise<void> => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

const SPEECH_DOWNLOAD_BYTES = RUNTIME_FEATURES.speech.total_size;
const VERIFIED_RESOURCES_JSON = {
  features: {
    ...RUNTIME_FEATURES,
    speech: {
      ...RUNTIME_FEATURES.speech,
      total_size: SPEECH_DOWNLOAD_BYTES,
    },
  },
};

function makeVoiceEnv({ worklet = true, workletError = false, transcribeReply }: {
  worklet?: boolean;
  workletError?: boolean;
  transcribeReply?: (message: unknown, worker: unknown) => string;
} = {}) {
  const workers: FakeWorker[] = [];
  const recordings: FakeMediaRecorder[] = [];
  const tracks: Array<EventTarget & { readyState: string; stop(): void }> = [];
  const workletNodes: FakeAudioWorkletNode[] = [];
  let decodeCalls = 0;
  let micPrompts = 0;

  class FakeWorker {
    url: string;
    messages: Array<{ id: number; action: string }> = [];
    terminated = false;
    constructor(url: string) { this.url = url; workers.push(this); }
    postMessage(message: { id: number; action: string }) {
      this.messages.push(message);
      if (message.action === 'init' || message.action === 'init-tinyasr') {
        queueMicrotask(() => (this as Handlers).onmessage?.({ data: { id: message.id, ok: true, ready: true } }));
      } else if (message.action === 'transcribe') {
        const reply = transcribeReply ? transcribeReply(message, this) : 'hello from cactus';
        queueMicrotask(() => (this as Handlers).onmessage?.({ data: { id: message.id, text: reply } }));
      } else {
        // The real worker answers every action; these fakes do not stream.
        queueMicrotask(() => (this as Handlers).onmessage?.({ data: { id: message.id, ok: true, native: false } }));
      }
    }
    terminate() { this.terminated = true; }
  }

  class FakeMediaRecorder {
    state = 'inactive';
    mimeType = 'audio/webm';
    stream: unknown;
    constructor(stream: unknown) { this.stream = stream; recordings.push(this); }
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      queueMicrotask(() => {
        (this as Handlers).ondataavailable?.({ data: new Blob(['fallback-audio']) });
        (this as Handlers).onstop?.();
      });
    }
  }

  class FakeAudioWorkletNode {
    port = {
      onmessage: null as ((event: { data: unknown }) => void) | null,
      postMessage: (msg: unknown) => { this.posted.push(msg); },
    };
    posted: unknown[] = [];
    disconnected = false;
    name: string;
    opts: unknown;
    constructor(_ctx: unknown, name: string, opts: unknown) {
      this.name = name;
      this.opts = opts;
      workletNodes.push(this);
    }
    connect() {}
    disconnect() { this.disconnected = true; }
    emitPcm(samples: Float32Array, level = 0.5) {
      const copy = new Float32Array(samples);
      this.port.onmessage?.({ data: { type: 'pcm', samples: copy.buffer } });
      this.port.onmessage?.({ data: { type: 'level', level } });
    }
  }

  class FakeAudioContext {
    state = 'running';
    closed = false;
    destination = {};
    audioWorklet = {
      addModule: async () => {
        if (workletError) throw new Error('worklet load failed');
      },
    };
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    async resume() {}
    async close() { this.closed = true; }
  }

  class OfflineAudioContext {
    async decodeAudioData() {
      decodeCalls++;
      return {
        numberOfChannels: 2,
        length: 6,
        sampleRate: 48000,
        getChannelData: (ch: number) => new Float32Array(ch === 0 ? [0.2, 0.2, 0.2, 0.6, 0.6, 0.6] : [0.4, 0.4, 0.4, 0.8, 0.8, 0.8]),
      };
    }
  }

  const stream = () => {
    const track = Object.assign(new EventTarget(), { readyState: 'live', stop() { this.readyState = 'ended'; } });
    tracks.push(track);
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  };

  const listeners = new Map<string, Set<() => void>>();
  const win: Record<string, unknown> = {
    Worker: FakeWorker,
    OfflineAudioContext,
    setTimeout,
    clearTimeout,
    addEventListener(type: string, fn: () => void) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type)!.add(fn); },
    removeEventListener(type: string, fn: () => void) { listeners.get(type)?.delete(fn); },
  };
  if (worklet) {
    win.AudioContext = FakeAudioContext;
    win.AudioWorkletNode = FakeAudioWorkletNode;
  }

  const context: Record<string, unknown> = {
    Worker: FakeWorker,
    MediaRecorder: FakeMediaRecorder,
    OfflineAudioContext,
    ...(worklet ? { AudioContext: FakeAudioContext, AudioWorkletNode: FakeAudioWorkletNode } : {}),
    Blob, URL, Float32Array, Event, EventTarget, DOMException, AbortController, AbortSignal, queueMicrotask, setTimeout, clearTimeout,
    fetch: async (url: unknown) => {
      if (String(url).endsWith('resources.json')) {
        return { ok: true, status: 200, json: async () => VERIFIED_RESOURCES_JSON };
      }
      return { ok: false, status: 404 };
    },
    window: win,
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    location: { href: 'https://example.test/s/demo/' },
    navigator: {
      language: 'en-US',
      locks: {
        request: async (_name: string, optsOrFn: unknown, maybeFn?: (lock: object) => unknown) => {
          const fn = (typeof optsOrFn === 'function' ? optsOrFn : maybeFn) as (lock: object) => unknown;
          return fn({});
        },
      },
      mediaDevices: { getUserMedia: async () => { micPrompts++; return stream(); } },
    },
  };
  runInNewContext(built.outputFiles[0].text, context);
  const loaded = context as typeof context & {
    VoiceDictation: typeof import('../src/voice/shared-worker.ts') & typeof import('../src/voice/capture.ts') & typeof import('../src/voice/dictation.ts');
  };

  const runtime = {
    identity: { page: 'demo', base: 'https://example.test/s/demo/' },
    assetUrl: (path: string) => `https://example.test/_tendril/runtime/r1/${path}`,
    on: () => () => {},
  };

  return {
    api: loaded.VoiceDictation,
    runtime, workers, recordings, tracks, workletNodes,
    get decodeCalls() { return decodeCalls; },
    get micPrompts() { return micPrompts; },
  };
}

test('SpeechCapture uses direct AudioWorklet 16kHz PCM without MediaRecorder/decodeAudioData, and falls back when AudioWorklet fails', async () => {
  const env = makeVoiceEnv({ worklet: true });
  const transcripts: string[] = [];
  const levels: number[] = [];
  const speech = {
    model: 'test-model',
    engine: { script: 'e.js', script_sha256: 'b'.repeat(64), script_size: 5, wasm: 'e.wasm', wasm_sha256: 'c'.repeat(64), wasm_size: 6 },
    url: 'model.bin',
    sha256: 'a'.repeat(64),
    size: 7,
  };
  const shared = env.api.getSharedSpeechWorker('https://example.test/runtime/voice-worker.js', speech.sha256);
  const capture = new env.api.SpeechCapture(
    {
      onConsent: async () => true,
      onInterim() {},
      onFinal: t => transcripts.push(t),
      onState() {},
      onError(m) { throw new Error(`Unexpected error: ${m}`); },
      onLevel: lvl => levels.push(lvl),
    },
    () => 'en-US',
    'https://example.test/runtime/',
    speech,
    'https://example.test/runtime/pcm-worklet.js',
    shared,
  );

  await capture.prepare();
  await capture.start();
  assert.equal(env.workletNodes.length, 1, 'AudioWorklet capture node created');
  assert.equal(env.recordings.length, 0, 'MediaRecorder is bypassed when AudioWorklet succeeds');

  env.workletNodes[0].emitPcm(new Float32Array(400).fill(0.25), 0.42);
  assert.equal(levels.at(-1), 0.42);
  capture.stop();
  await new Promise(r => setTimeout(r, 60));
  await tick();

  assert.equal(env.decodeCalls, 0, 'OfflineAudioContext.decodeAudioData is never needed for PCM capture');
  assert.deepEqual(transcripts, ['hello from cactus']);
  assert.equal(env.tracks[0].readyState, 'ended');
  capture.dispose();

  const fb = makeVoiceEnv({ worklet: true, workletError: true });
  const fbTranscripts: string[] = [];
  const fbCapture = new fb.api.SpeechCapture(
    {
      onConsent: async () => true,
      onInterim() {},
      onFinal: t => fbTranscripts.push(t),
      onState() {},
      onError(m) { throw new Error(`Unexpected fallback error: ${m}`); },
    },
    () => 'en-US',
    'https://example.test/runtime/',
    speech,
    'https://example.test/runtime/pcm-worklet.js',
    fb.api.getSharedSpeechWorker('https://example.test/runtime/voice-worker.js', speech.sha256),
  );
  await fbCapture.prepare();
  await fbCapture.start();
  assert.equal(fb.recordings.length, 1, 'Falls back cleanly to MediaRecorder');
  fbCapture.stop();
  await new Promise(r => setTimeout(r, 25));
  await tick();
  assert.equal(fb.decodeCalls, 1);
  assert.deepEqual(fbTranscripts, ['hello from cactus']);
  fbCapture.dispose();
});

test('transcribeAudio chunks >28s recordings automatically without touching the microphone', async () => {
  let chunkIndex = 0;
  const env = makeVoiceEnv({ transcribeReply: () => `part-${++chunkIndex}` });
  const longPcm = new Float32Array(16_000 * 35).fill(0.1);
  const result = await env.api.transcribeAudio(fake(env.runtime), longPcm, { language: 'en-US' });
  assert.equal(env.micPrompts, 0, 'transcribeAudio never prompts for microphone');
  assert.equal(result.text, 'part-1 part-2');
  assert.equal(result.language, 'en');
  assert.equal(result.durationMs, 35_000);
});

test('bindDictation wires button state, appends/replaces into a textarea, and dispatches input events', async () => {
  const env = makeVoiceEnv({ worklet: true, transcribeReply: () => 'water the tomatoes' });
  let inputEvents = 0;
  const textarea = Object.assign(new EventTarget(), {
    value: 'Morning chores:',
    focused: false,
    focus() { this.focused = true; },
  });
  textarea.addEventListener('input', () => { inputEvents++; });

  const attrs = new Map<string, string>();
  const props = new Map<string, string>();
  const button = Object.assign(new EventTarget(), {
    dataset: {} as Record<string, string>,
    style: { setProperty(k: string, v: string | null) { props.set(k, v ?? ''); } },
    setAttribute(k: string, v: string) { attrs.set(k, v); },
  });

  const dictation = env.api.bindDictation(
    fake(env.runtime),
    fake(textarea) as HTMLTextAreaElement,
    { button: fake(button) as HTMLButtonElement, mode: 'append' },
  );
  assert.equal(button.dataset.state, 'idle');
  assert.equal(attrs.get('aria-pressed'), 'false');

  await dictation.start();
  assert.equal(dictation.state, 'recording');
  assert.equal(button.dataset.state, 'recording');
  assert.equal(attrs.get('aria-pressed'), 'true');

  env.workletNodes[0].emitPcm(new Float32Array(320).fill(0.2), 0.75);
  assert.equal(props.get('--level'), '0.750');

  dictation.stop();
  await new Promise(r => setTimeout(r, 60));
  await tick();

  assert.equal(textarea.value, 'Morning chores: water the tomatoes');
  assert.equal(inputEvents, 1, 'Dispatches standard input event');
  assert.equal(textarea.focused, true);
  assert.equal(dictation.state, 'idle');
  dictation.dispose();
});
