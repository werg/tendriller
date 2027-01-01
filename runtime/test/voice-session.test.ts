import test from 'node:test';
import { fake } from '../../scripts/test/helpers/fake.ts';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from '../../scripts/lib/esbuild.ts';
import { RUNTIME_FEATURES } from '../resources.ts';

interface Handlers {
  onmessage?: (event: { data: unknown }) => void;
  onstart?: () => void;
  onend?: () => void;
  onresult?: (event: object) => void;
  onstop?: () => void;
  ondataavailable?: (event: { data: Blob }) => void;
}

const built = await build({
  entryPoints: [new URL('../src/voice/index.ts', import.meta.url).pathname],
  bundle: true, format: 'iife', globalName: 'Voice', platform: 'browser', write: false,
});
const tick = async (): Promise<void> => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

function sharedLocks() {
  let owner: object | null = null;
  return {
    async request(_name: string, _options: unknown, callback: (token: object | null) => unknown) {
      const token = owner ? null : {};
      if (token) owner = token;
      try { return await callback(token); }
      finally { if (owner === token) owner = null; }
    },
    get held() { return !!owner; },
  };
}

function environment({ locks = sharedLocks(), consent = () => true, media, metadata, autoInit = true, delayedEnd = false, onTranscript, onStatus }: {
  locks?: ReturnType<typeof sharedLocks>;
  consent?: (request?: unknown) => boolean | Promise<boolean>;
  media?: (stream: () => unknown) => Promise<unknown>;
  metadata?: (options?: RequestInit) => unknown;
  autoInit?: boolean;
  delayedEnd?: boolean;
  onTranscript?: (value: string) => unknown;
  onStatus?: (value: unknown) => unknown;
} = {}) {
  const workers: Worker[] = [];
  const recorders: MediaRecorder[] = [];
  const tracks: Array<EventTarget & { readyState: string; stop(): void }> = [];
  const recognizers: Recognition[] = [];
  const consents: Array<{ engine?: string; phrase?: string }> = [];
  const statuses: Array<{ message?: string }> = [];
  const transcripts: string[] = [];
  const spoken: Array<{ text: string; activeMicrophones: number }> = [];
  const fetches: Array<{ url: unknown; options?: RequestInit }> = [];
  const settings = new Map<string, string>();
  const listeners = new Map<string, Set<() => void>>();
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let serial = 0, prompts = 0;
  const clock = {
    setTimeout(fn: () => void, ms: number) { const id = ++serial; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id: number) { timers.delete(id); },
  };
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const win = Object.assign(new EventTarget(), {
    ...clock,
    speechSynthesis: {
      speaking: false, cancel() {},
      speak(utterance: { text: string }) {
        spoken.push({ text: utterance.text, activeMicrophones: tracks.filter(track => track.readyState === 'live').length });
      },
    },
  });
  class Recognition {
    processLocally = false;
    results: Array<{ isFinal: boolean; 0: { transcript: string } }> = [];
    started = false;
    aborted = false;
    constructor() { recognizers.push(this); }
    start() { this.started = true; (this as Handlers).onstart?.(); }
    abort() { this.aborted = true; if (!delayedEnd) (this as Handlers).onend?.(); }
    heard(transcript: string) {
      const resultIndex = this.results.length;
      this.results.push({ isFinal: true, 0: { transcript } });
      (this as Handlers).onresult?.({ resultIndex, results: this.results });
    }
    static async available() { return 'available'; }
    static async install() { return true; }
  }
  Object.assign(win, { SpeechRecognition: Recognition });
  class Worker {
    url: string;
    messages: Array<{ id: number; action: string }> = [];
    terminated = false;
    constructor(url: string) { this.url = url; workers.push(this); }
    postMessage(message: { id: number; action: string }) {
      this.messages.push(message);
      if (autoInit && (message.action === 'init' || message.action === 'init-tinyasr')) queueMicrotask(() => this.respond(message.action, { ready: true }));
    }
    respond(action: string, result: Record<string, unknown> = {}) {
      const message = this.messages.findLast(item => item.action === action);
      assert.ok(message, `Missing worker ${action}`);
      (this as Handlers).onmessage?.({ data: { id: message.id, ...result } });
    }
    terminate() { this.terminated = true; }
  }
  class MediaRecorder {
    state = 'inactive'; mimeType = 'audio/webm'; stream: unknown;
    constructor(stream: unknown) { this.stream = stream; recorders.push(this); }
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      queueMicrotask(() => { (this as Handlers).ondataavailable?.({ data: new Blob(['utterance']) }); (this as Handlers).onstop?.(); });
    }
  }
  const stream = () => {
    const track = Object.assign(new EventTarget(), { readyState: 'live', stop() { this.readyState = 'ended'; } });
    tracks.push(track);
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  };
  class OfflineAudioContext {
    async decodeAudioData() { return { numberOfChannels: 1, length: 160, sampleRate: 16000, getChannelData: () => new Float32Array(160).fill(.1) }; }
  }
  Object.assign(win, { Worker, OfflineAudioContext });
  const runtime = {
    identity: { page: 'page', base: 'https://example.test/page/' },
    assetUrl: (name: string) => `https://example.test/runtime/${name}`,
    on(type: string, listener: () => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
      return () => listeners.get(type)!.delete(listener);
    },
  };
  const context: Record<string, unknown> = {
    window: win, document: doc,
    navigator: {
      language: 'en-US', locks,
      mediaDevices: { getUserMedia: async () => { prompts++; return media ? media(stream) : stream(); } },
    },
    location: { href: runtime.identity.base }, isSecureContext: true, ...clock,
    Error, TypeError, DOMException, AbortController, URL, Blob, Float32Array, Worker, MediaRecorder, OfflineAudioContext, queueMicrotask,
    SpeechSynthesisUtterance: class { text: string; constructor(text: string) { this.text = text; } },
    localStorage: { getItem: (key: string) => settings.get(key) || null, setItem: (key: string, value: string) => settings.set(key, value) },
    fetch: async (url: unknown, options?: RequestInit) => {
      fetches.push({ url, options });
      return metadata ? metadata(options) : { ok: true, json: async () => ({ features: structuredClone(RUNTIME_FEATURES) }) };
    },
  };
  runInNewContext(built.outputFiles[0].text, context);
  const loaded = context as typeof context & { Voice: typeof import('../src/voice/index.ts') };
  const voice = loaded.Voice.createVoice(fake(runtime), {
    consent(request) { consents.push(request as { engine?: string; phrase?: string }); return consent(request); },
    transcript(text) { transcripts.push(text); onTranscript?.(text); },
    status(status) { statuses.push(status as { message?: string }); onStatus?.(status); },
  });
  return {
    voice, context, workers, recorders, tracks, recognizers, consents, statuses, transcripts, spoken, fetches, locks, timers, window: win, document: doc,
    get prompts() { return prompts; },
    emit(type: string) { for (const listener of listeners.get(type) || []) listener(); },
    get subscribed() { return [...listeners.values()].reduce((sum, current) => sum + current.size, 0); },
  };
}

test('stopping during resource loading prevents a late worker or microphone', async () => {
  let resolve!: (value: unknown) => void;
  const env = environment({ metadata: () => new Promise(done => { resolve = done; }) });
  const pending = env.voice.startCapture(); await tick(); assert.equal(env.fetches.length, 1);
  env.voice.stop(); assert.equal(env.fetches[0].options?.signal?.aborted, true);
  resolve({ ok: true, json: async () => ({ features: structuredClone(RUNTIME_FEATURES) }) });
  await pending; await tick();
  assert.equal(env.workers.length, 0); assert.equal(env.prompts, 0); assert.equal(env.locks.held, false); env.voice.dispose();
});

test('a cancelled late microphone permission keeps all adapters excluded until its stream is stopped', async () => {
  const locks = sharedLocks();
  let grant!: () => void;
  const first = environment({ locks, media: stream => new Promise(resolve => { grant = () => resolve(stream()); }) });
  const other = environment({ locks });
  const pending = first.voice.startCapture(); await tick(); assert.equal(first.prompts, 1); assert.equal(locks.held, true);
  first.voice.stop(); await pending; await tick(); assert.equal(locks.held, true);
  assert.equal(await other.voice.startWake({ phrase: 'Hey Tendril', mode: 'browser' }), false);
  assert.equal(other.recognizers.length, 0); assert.match(other.statuses.at(-1)?.message ?? '', /Another tab/);
  grant(); await tick(); assert.equal(first.tracks[0].readyState, 'ended'); assert.equal(first.recorders.length, 0); assert.equal(locks.held, false);
  assert.equal(await other.voice.startWake({ phrase: 'Hey Tendril', mode: 'browser' }), true);
  first.voice.dispose(); other.voice.dispose(); await tick(); assert.equal(locks.held, false);
});

test('settings mutation during consent cannot change local recognition into a network provider', async () => {
  let decide!: (value: boolean) => void;
  const env = environment({ consent: () => new Promise(resolve => { decide = resolve; }) });
  const settings = { phrase: 'Hey Tendril', mode: 'local' as 'local' | 'browser' };
  const pending = env.voice.startWake(settings); await tick();
  settings.phrase = 'Different Phrase'; settings.mode = 'browser';
  assert.equal(env.consents[0].engine, 'local'); assert.equal(env.consents[0].phrase, 'Hey Tendril');
  decide(true); assert.equal(await pending, true); const rec = env.recognizers.at(-1)!;
  assert.equal(rec.processLocally, true); rec.heard('Different Phrase, do not accept'); assert.deepEqual(env.transcripts, []);
  rec.heard('Hey Tendril, accepted command'); assert.deepEqual(env.transcripts, ['accepted command']); env.voice.dispose();
});

test('output stops active input before speech is queued and drops delayed feedback', async () => {
  const env = environment(); await env.voice.enableOutput();
  await env.voice.startCapture(); env.voice.speak('Hey Tendril, this is output');
  assert.equal(env.tracks[0].readyState, 'ended'); assert.equal(env.voice.microphoneActive, false);
  await tick(); assert.deepEqual(env.spoken, [{ text: 'Hey Tendril, this is output', activeMicrophones: 0 }]); assert.deepEqual(env.transcripts, []);
  assert.equal(await env.voice.startWake({ phrase: 'Hey Tendril', mode: 'browser' }), true);
  const rec = env.recognizers.at(-1)!; env.voice.speak('Hey Tendril, feedback'); await tick(); rec.heard('Hey Tendril, feedback');
  assert.deepEqual(env.transcripts, []); assert.equal(rec.aborted, true); env.voice.dispose();
});

test('throwing consent, transcript, and status callbacks cannot retain microphone ownership', async () => {
  const denied = environment({ consent: () => { throw new Error('consent failed'); } });
  assert.equal(await denied.voice.startWake({ phrase: 'Hey Tendril', mode: 'browser' }), false);
  assert.equal(denied.locks.held, false); assert.equal(denied.recognizers.length, 0); denied.voice.dispose();
  const env = environment({ onTranscript: () => { throw new Error('page callback failed'); }, onStatus: () => { throw new Error('UI observer failed'); } });
  assert.equal(await env.voice.startWake({ phrase: 'Hey Tendril', mode: 'browser' }), true);
  env.recognizers.at(-1)!.heard('Hey Tendril, command'); await tick();
  assert.equal(env.voice.listening, false); assert.equal(env.voice.microphoneActive, false); assert.equal(env.locks.held, false);
  assert.equal(env.voice.wakeStatus.state, 'error'); env.voice.dispose();
});
