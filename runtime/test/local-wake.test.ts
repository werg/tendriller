import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from '../../scripts/lib/esbuild.ts';

interface Handlers {
  onmessage?: (event: { data: unknown }) => void;
}

const compiled = await build({ stdin: { contents: "export * from './local-wake.ts'; export { getSharedSpeechWorker } from './shared-worker.ts';", resolveDir: new URL('../src/voice', import.meta.url).pathname, loader: 'ts' }, bundle: true, format: 'iife', globalName: 'Local', platform: 'browser', write: false });
const tick = async (): Promise<void> => { for (let i = 0; i < 60; i++) await Promise.resolve(); };

interface FakeStream {
  getTracks(): Array<{ stop(): void; readyState: string; muted: boolean }>;
  getAudioTracks(): Array<{ stop(): void; readyState: string; muted: boolean }>;
}

interface EnvOptions {
  microphone?: (stream: () => FakeStream) => Promise<unknown>;
  resume?: () => Promise<void>;
  addModule?: () => Promise<void>;
}

function environment({ microphone, resume, addModule }: EnvOptions = {}) {
  const contexts: FakeAudioContext[] = [];
  const workers: FakeWorker[] = [];
  const worklets: FakeWorklet[] = [];
  const tracks: Array<EventTarget & { readyState: string; muted: boolean; stop(): void }> = [];
  const states: Array<{ state: string; detail: unknown }> = [];
  const commands: string[] = [];
  const wakes: boolean[] = [];
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let serial = 0, requests = 0, speaking = false;
  const clock = {
    setTimeout(fn: () => void, ms: number) { const id = ++serial; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id: number) { timers.delete(id); },
  };
  class FakeAudioContext extends EventTarget {
    state = 'suspended';
    destination = {};
    sampleRate = 48000;
    audioWorklet = { addModule: async () => { if (addModule) await addModule(); } };
    constructor() { super(); contexts.push(this); }
    async resume() { if (resume) await resume(); this.state = 'running'; }
    async close() { this.state = 'closed'; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  }
  class FakeWorker {
    messages: Array<{ id: number; action: string }> = [];
    terminated = false;
    constructor() { workers.push(this); }
    postMessage(message: { id: number; action: string }) { this.messages.push(message); }
    terminate() { this.terminated = true; }
    respond(action: string, result: Record<string, unknown>) {
      const request = this.messages.findLast(item => item.action === action);
      assert.ok(request, `No ${action} message`);
      (this as Handlers).onmessage?.({ data: { id: request.id, ...result } });
    }
  }
  class FakeWorklet {
    port = {
      messages: [] as Array<{ type: string; sequence?: number }>,
      onmessage: undefined as ((event: { data: unknown }) => void) | undefined,
      postMessage(message: { type: string; sequence?: number }) { this.messages.push(message); },
      close() {},
    };
    constructor() { worklets.push(this); }
    connect() {}
    disconnect() {}
    utterance(sequence = this.port.messages.findLast(message => message.type === 'listen')?.sequence) {
      this.port.onmessage?.({ data: { type: 'utterance', sequence, samples: new Float32Array(1600).fill(0.1).buffer } });
    }
  }
  const stream = (): FakeStream => {
    const track = Object.assign(new EventTarget(), { readyState: 'live', muted: false, stop() { this.readyState = 'ended'; } });
    tracks.push(track);
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  };
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const win = Object.assign(new EventTarget(), { AudioContext: FakeAudioContext, speechSynthesis: { speaking: false } });
  const context: Record<string, unknown> = {
    window: win, document: doc, AudioWorkletNode: FakeWorklet, Worker: FakeWorker, WebAssembly,
    navigator: { mediaDevices: { getUserMedia: () => { requests++; return microphone ? microphone(stream) : Promise.resolve(stream()); } } },
    AbortController, location: { href: 'https://example.test/page/' }, DOMException, Event, ArrayBuffer, Float32Array, Uint8Array, URL, Date, ...clock,
  };
  runInNewContext(compiled.outputFiles[0].text, context);
  const loaded = context as typeof context & { Local: typeof import('../src/voice/local-wake.ts') & typeof import('../src/voice/shared-worker.ts') };
  const capture = new loaded.Local.LocalWakeCapture({
    onState: (state: string, detail?: string) => states.push({ state, detail }),
    onWake: () => wakes.push(true),
    onCommand: (text: string) => commands.push(text),
    isOutputSpeaking: () => speaking,
  });
  const settings = {
    phrase: 'Hey Tendril', lang: 'en-US', sharedWorker: loaded.Local.getSharedSpeechWorker('https://example.test/runtime/voice-worker.js', 'a'.repeat(64)), workletUrl: '/voice-pcm-worklet.js',
    speech: {
      model: 'test-model', url: '/model', sha256: 'a'.repeat(64), size: 4,
      engine: { script: '/engine', script_sha256: 'b'.repeat(64), wasm: '/wasm', wasm_sha256: 'c'.repeat(64) },
    },
  };
  return {
    capture, settings, contexts, workers, worklets, tracks, states, commands, wakes, timers, document: doc, window: win, stream,
    get requests() { return requests; },
    setSpeaking(value: boolean) { speaking = value; },
    async start() { const task = capture.start(settings); await tick(); workers.at(-1)!.respond('init', { ready: true }); assert.equal(await task, true); },
    expire(ms: number) { const found = [...timers.entries()].find(([, timer]) => timer.ms === ms); assert.ok(found, `Missing ${ms}ms timer`); timers.delete(found[0]); found[1].fn(); },
  };
}

test('construction is inert; download/preparation precedes one microphone and one worker request at a time', async () => {
  const env = environment(); assert.equal(env.contexts.length, 0); assert.equal(env.requests, 0);
  env.capture.unlock(); assert.equal(env.contexts.length, 1);
  const starting = env.capture.start(env.settings); await tick();
  assert.equal(env.capture.preparing, true); assert.equal(env.requests, 0); assert.equal(env.capture.microphoneActive, false);
  env.workers[0].respond('init', { ready: true }); assert.equal(await starting, true);
  assert.equal(env.contexts.length, 1, 'gesture-unlocked context was retained'); assert.equal(env.requests, 1);
  assert.equal(env.capture.microphoneActive, true); assert.equal(env.states.at(-1)?.state, 'listening');
  env.worklets[0].utterance(); env.worklets[0].utterance(); await tick(); // the shared worker's queue posts a moment later
  assert.equal(env.workers[0].messages.filter(message => message.action === 'detect').length, 1);
  env.workers[0].respond('detect', { matched: false, command: '' }); await tick();
  assert.deepEqual(env.commands, []); assert.equal(env.states.at(-1)?.state, 'listening');
  env.capture.stop(); await tick(); assert.equal(env.timers.size, 0); assert.equal(env.tracks[0].readyState, 'ended'); assert.equal(env.contexts[0].state, 'closed'); assert.equal(env.workers[0].terminated, true);
});

test('phrase-only opens an eight-second command window; same-utterance commands and duplicate frames deliver once', async () => {
  const env = environment(); await env.start();
  env.worklets[0].utterance(); await tick(); env.workers[0].respond('detect', { matched: true, command: '' }); await tick();
  assert.equal(env.wakes.length, 1); assert.equal(env.states.at(-1)?.state, 'command');
  const sequence = env.worklets[0].port.messages.at(-1)?.sequence;
  env.worklets[0].utterance(); await tick(); env.workers[0].respond('transcribe', { text: 'turn on the lights' }); await tick();
  assert.deepEqual(env.commands, ['turn on the lights']);
  env.worklets[0].utterance(sequence); await tick(); assert.equal(env.workers[0].messages.filter(message => message.action === 'transcribe').length, 1);
  env.expire(1000); env.worklets[0].utterance(); await tick(); env.workers[0].respond('detect', { matched: true, command: 'close the window' }); await tick();
  assert.deepEqual(env.commands, ['turn on the lights', 'close the window']);
  env.capture.stop(); await tick(); assert.equal(env.timers.size, 0);
});

test('expired command windows discard partial speech and late transcripts cannot survive stop', async () => {
  const env = environment(); await env.start();
  env.worklets[0].utterance(); await tick(); env.workers[0].respond('detect', { matched: true, command: '' }); await tick();
  const oldSequence = env.worklets[0].port.messages.at(-1)?.sequence;
  env.expire(8000); env.worklets[0].utterance(oldSequence); await tick();
  assert.equal(env.workers[0].messages.some(message => message.action === 'transcribe'), false);
  env.worklets[0].utterance(); await tick(); env.capture.stop(); env.workers[0].respond('detect', { matched: true, command: 'must not escape' }); await tick();
  assert.deepEqual(env.commands, []); assert.equal(env.timers.size, 0);
});

test('cancelled pending permission retains its settlement promise until late granted tracks are stopped', async () => {
  let release!: () => void;
  const env = environment({ microphone: stream => new Promise(resolve => { release = () => resolve(stream()); }) });
  const starting = env.capture.start(env.settings); await tick(); env.workers[0].respond('init', { ready: true }); await tick();
  assert.equal(env.requests, 1); let settled = false; const settlement = env.capture.microphoneSettled.then(() => { settled = true; });
  env.capture.stop(); await tick(); assert.equal(settled, false); assert.equal(env.capture.microphoneActive, false);
  assert.equal(await starting, false, 'the public start resolves before the native permission prompt settles');
  assert.equal(await env.capture.start(env.settings), false); assert.equal(env.requests, 1, 'standalone class also excludes an overlapping permission prompt');
  release(); await settlement;
  assert.equal(env.tracks[0].readyState, 'ended'); assert.equal(env.worklets.length, 0); assert.deepEqual(env.commands, []); assert.equal(env.timers.size, 0);
});

test('visibility, track mute, audio interruption and output feedback stop resources with no auto-rearm', async () => {
  const interrupts: Array<(env: ReturnType<typeof environment>) => void> = [
    env => { env.document.visibilityState = 'hidden'; env.document.dispatchEvent(new Event('visibilitychange')); },
    env => env.tracks[0].dispatchEvent(new Event('mute')),
    env => { env.contexts[0].state = 'interrupted'; env.contexts[0].dispatchEvent(new Event('statechange')); },
    env => { env.setSpeaking(true); env.worklets[0].utterance(); },
  ];
  for (const interrupt of interrupts) {
    const env = environment(); await env.start(); interrupt(env); await tick();
    assert.equal(env.capture.running, false); assert.equal(env.tracks[0].readyState, 'ended'); assert.equal(env.workers[0].terminated, true); assert.equal(env.states.at(-1)?.state, 'paused');
    env.document.visibilityState = 'visible'; env.document.dispatchEvent(new Event('visibilitychange')); assert.equal(env.requests, 1); assert.equal(env.timers.size, 0);
  }
});

test('a stalled inference, five-minute session or pending audio unlock is bounded and cancellable', async () => {
  const slow = environment(); await slow.start(); slow.worklets[0].utterance(); slow.expire(10000); await tick();
  assert.equal(slow.capture.running, false); assert.equal(slow.tracks[0].readyState, 'ended'); assert.match(String(slow.states.at(-1)?.detail), /too long/); assert.equal(slow.timers.size, 0);
  const long = environment(); await long.start(); long.expire(300000); await tick(); assert.equal(long.capture.running, false); assert.equal(long.timers.size, 0);
  const pending = environment({ resume: () => new Promise(() => {}) });
  const starting = pending.capture.start(pending.settings); await tick(); pending.capture.stop(); assert.equal(await starting, false); await tick();
  assert.equal(pending.requests, 0); assert.equal(pending.timers.size, 0); assert.equal(pending.contexts[0].state, 'closed');
});

test('a stalled model load times out without ever requesting microphone permission', async () => {
  const env = environment(); const starting = env.capture.start(env.settings); await tick();
  env.expire(120000); assert.equal(await starting, false); await tick();
  assert.equal(env.requests, 0); assert.equal(env.contexts[0].state, 'closed'); assert.equal(env.workers[0].terminated, true); assert.equal(env.timers.size, 0);
});
