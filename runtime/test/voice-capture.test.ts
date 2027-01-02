import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from '../../scripts/lib/esbuild.ts';

interface Handlers {
  onmessage?: (event: { data: unknown }) => void;
  onstop?: () => void;
  ondataavailable?: (event: { data: Blob }) => void;
}

const built = await build({ stdin: { contents: "export * from './capture.ts'; export { getSharedSpeechWorker } from './shared-worker.ts';", resolveDir: new URL('../src/voice', import.meta.url).pathname, loader: 'ts' }, bundle: true, format: 'iife', globalName: 'Capture', platform: 'browser', write: false });
const tick = async (): Promise<void> => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

function environment({ consent = async () => true, media, decode, delayedStop = false }: {
  consent?: () => Promise<boolean>;
  media?: (stream: () => unknown) => Promise<unknown>;
  decode?: () => Promise<unknown>;
  delayedStop?: boolean;
} = {}) {
  const workers: FakeWorker[] = [];
  const recordings: FakeMediaRecorder[] = [];
  const tracks: Array<EventTarget & { readyState: string; stop(): void }> = [];
  const transcripts: string[] = [];
  const states: boolean[] = [];
  const errors: string[] = [];
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let serial = 0, prompts = 0;
  const clock = {
    setTimeout(fn: () => void, ms: number) { const id = ++serial; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id: number) { timers.delete(id); },
  };
  class FakeWorker {
    url: string;
    messages: Array<{ id: number; action: string; modelSize?: number; engine?: { script_sha256: string } }> = [];
    terminated = false;
    onerror?: (ev: { message: string }) => void;
    constructor(url: string) { this.url = url; workers.push(this); }
    postMessage(message: { id: number; action: string; modelSize?: number; engine?: { script_sha256: string } }) { this.messages.push(message); }
    terminate() { this.terminated = true; }
    respond(action: string, result: Record<string, unknown> = {}) {
      const message = this.messages.findLast(item => item.action === action);
      assert.ok(message, `No ${action} request`);
      (this as Handlers).onmessage?.({ data: { id: message.id, ...result } });
    }
  }
  class FakeMediaRecorder {
    state = 'inactive';
    mimeType = 'audio/webm';
    stream: unknown;
    complete!: () => void;
    constructor(stream: unknown) { this.stream = stream; recordings.push(this); }
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      this.complete = () => { (this as Handlers).ondataavailable?.({ data: new Blob(['recorded audio']) }); (this as Handlers).onstop?.(); };
      if (!delayedStop) queueMicrotask(this.complete);
    }
  }
  const stream = () => {
    const track = Object.assign(new EventTarget(), { readyState: 'live', stop() { this.readyState = 'ended'; } });
    tracks.push(track);
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  };
  class OfflineAudioContext {
    async decodeAudioData() {
      return decode ? decode() : { numberOfChannels: 1, length: 3, sampleRate: 16000, getChannelData: () => new Float32Array([.1, -.1, 0]) };
    }
  }
  const context: Record<string, unknown> = {
    Worker: FakeWorker, MediaRecorder: FakeMediaRecorder, OfflineAudioContext, Blob, URL, Float32Array, AbortController, DOMException, queueMicrotask, ...clock,
    window: { Worker: FakeWorker, OfflineAudioContext, ...clock }, location: { href: 'https://example.test/page/' },
    navigator: { mediaDevices: { getUserMedia: async () => { prompts++; return media ? media(stream) : stream(); } } },
  };
  runInNewContext(built.outputFiles[0].text, context);
  const loaded = context as typeof context & { Capture: typeof import('../src/voice/capture.ts') & typeof import('../src/voice/shared-worker.ts') };
  const sha256 = 'a'.repeat(64);
  const capture = new loaded.Capture.SpeechCapture(
    { onConsent: consent, onInterim() {}, onFinal: text => transcripts.push(text), onState: active => states.push(active), onError: message => errors.push(message) },
    {
      language: () => 'en-US',
      worker: loaded.Capture.getSharedSpeechWorker('https://example.test/runtime/voice-worker.js', sha256),
      speech: { model: 'test-model', engine: { script: 'engine.js', script_sha256: 'b'.repeat(64), script_size: 5, wasm: 'engine.wasm', wasm_sha256: 'c'.repeat(64), wasm_size: 6 }, url: 'model.bin', sha256, size: 7 },
    },
  );
  return {
    capture, workers, recordings, tracks, transcripts, states, errors, timers, stream,
    get prompts() { return prompts; },
    async ready() { const result = capture.prepare(); await tick(); workers.at(-1)!.respond('init'); await result; },
    expire(ms: number) { const found = [...timers.entries()].find(([, timer]) => timer.ms === ms); assert.ok(found, `No ${ms}ms deadline`); timers.delete(found[0]); found[1].fn(); },
  };
}

test('preparation is shared and inert until recording; concurrent recording cannot replace an active transcription', async () => {
  const env = environment();
  assert.equal(env.prompts, 0); assert.equal(env.workers.length, 0);
  const first = env.capture.prepare(), second = env.capture.prepare(); await tick();
  assert.equal(env.workers.length, 1); assert.equal(env.workers[0].url, 'https://example.test/runtime/voice-worker.js');
  assert.equal(env.workers[0].messages[0].modelSize, 7); assert.equal(env.workers[0].messages[0].engine?.script_sha256, 'b'.repeat(64));
  env.workers[0].respond('init'); await Promise.all([first, second]); assert.equal(env.prompts, 0);
  await Promise.all([env.capture.start(), env.capture.start()]); assert.equal(env.prompts, 1); assert.equal(env.capture.listening, true);
  env.capture.stop(); await tick();
  assert.equal(env.capture.listening, false); assert.equal(env.tracks[0].readyState, 'ended');
  await env.capture.start(); assert.equal(env.prompts, 1); assert.match(env.errors.at(-1) ?? '', /still in progress/);
  env.workers[0].respond('transcribe', { text: '  deliberate input  ' }); await tick();
  assert.deepEqual(env.transcripts, ['deliberate input']); assert.equal(env.timers.size, 0);
  env.capture.dispose();
});

test('cancelled microphone permissions, recordings and decoding never deliver a late command', async () => {
  let release!: () => void;
  const waiting = environment({ media: stream => new Promise(resolve => { release = () => resolve(stream()); }) });
  await waiting.ready(); const starting = waiting.capture.start(); await tick(); waiting.capture.cancel(); release(); await starting;
  assert.equal(waiting.tracks[0].readyState, 'ended'); assert.equal(waiting.recordings.length, 0); assert.deepEqual(waiting.transcripts, []); waiting.capture.dispose();

  let decoded!: (v: unknown) => void;
  const env = environment({ decode: () => new Promise(resolve => { decoded = resolve; }) });
  await env.ready(); await env.capture.start(); env.capture.stop(); await tick(); env.capture.cancel();
  assert.equal(env.capture.listening, false); assert.equal(env.tracks[0].readyState, 'ended');
  decoded({ numberOfChannels: 1, length: 1, sampleRate: 16000, getChannelData: () => new Float32Array([0]) }); await tick();
  assert.equal(env.workers[0].messages.some(message => message.action === 'transcribe'), false); assert.deepEqual(env.transcripts, []);
  await env.ready();
  await env.capture.start(); env.capture.cancel(); assert.equal(env.capture.listening, false); assert.equal(env.tracks[1].readyState, 'ended');
  const stoppedPrompts = env.prompts; await env.capture.start(); await tick(); assert.equal(env.prompts, stoppedPrompts + 1);
  assert.equal(env.capture.listening, true); assert.equal(env.tracks[2].readyState, 'live');
  env.capture.dispose();
});

test('finish closes the microphone synchronously even when recorder delivery is late or missing', async () => {
  const env = environment({ delayedStop: true }); await env.ready(); await env.capture.start();
  env.capture.stop(); assert.equal(env.capture.microphoneActive, false); assert.equal(env.tracks[0].readyState, 'ended');
  assert.equal(env.workers[0].messages.some(message => message.action === 'transcribe'), false);
  env.recordings[0].complete(); await tick(); env.workers[0].respond('transcribe', { text: 'saved words' }); await tick();
  assert.deepEqual(env.transcripts, ['saved words']); env.capture.dispose();
  const stalled = environment({ delayedStop: true }); await stalled.ready(); await stalled.capture.start(); stalled.capture.stop();
  stalled.expire(5000); assert.match(stalled.errors.at(-1) ?? '', /did not finish/); assert.equal(stalled.tracks[0].readyState, 'ended');
  stalled.recordings[0].complete(); await tick(); assert.deepEqual(stalled.transcripts, []); stalled.capture.dispose();
});

test('microphone interruption and cancellation during inference terminate input and suppress late words', async () => {
  for (const type of ['ended', 'mute']) {
    const env = environment(); await env.ready(); await env.capture.start();
    env.tracks[0].dispatchEvent(new Event(type)); assert.equal(env.capture.listening, false); assert.equal(env.tracks[0].readyState, 'ended');
    await tick(); assert.match(env.errors.at(-1) ?? '', /interrupted/); assert.deepEqual(env.transcripts, []); env.capture.dispose();
  }
  const env = environment(); await env.ready(); await env.capture.start(); env.capture.stop(); await tick();
  env.capture.cancel(); env.workers[0].respond('transcribe', { text: 'late' }); await tick();
  assert.deepEqual(env.transcripts, []); assert.equal(env.timers.size, 0);
  env.capture.dispose(); assert.equal(env.workers[0].terminated, true, 'the last holder ends the worker');
});

test('a speech worker that fails after it was prepared is started again for the next recording', async () => {
  const env = environment(); await env.ready();
  env.workers[0].onerror?.({ message: 'out of memory' });
  const starting = env.capture.start(); await tick();
  assert.equal(env.workers.length, 2); env.workers[1].respond('init'); await starting;
  assert.equal(env.capture.listening, true); env.capture.dispose();
});

test('worker load errors and HTTP failure details are preserved instead of genericized', async () => {
  const env = environment();
  const preparing = env.capture.prepare();
  await tick();
  env.workers[0].onerror?.({ message: 'Speech speech code download failed (404: The runtime resource is not installed)' });
  await assert.rejects(preparing, /404: The runtime resource is not installed/);
  env.capture.dispose();

  const env2 = environment();
  const starting = env2.capture.start();
  await tick();
  env2.workers[0].respond('init', { error: 'Speech speech code download failed (404: The runtime resource is not installed)' });
  await starting;
  assert.match(env2.errors.at(-1) ?? '', /404: The runtime resource is not installed/);
  env2.capture.dispose();
});
