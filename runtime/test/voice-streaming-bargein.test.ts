import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from '../../scripts/lib/esbuild.ts';
import { SpeechTextChunker, sanitizeForSpeech } from '../src/voice/speech-streamer.ts';
import { BargeInDetector, BargeInMonitor, isLikelySelfEcho, isStopOnlyCommand } from '../src/voice/barge-in.ts';
import { ChatStreamController } from '../src/utility/chat-streams.ts';
import type { SpeechOutputStream } from '../src/voice/types.ts';

const outputBuilt = await build({
  entryPoints: [new URL('../src/voice/output.ts', import.meta.url).pathname],
  bundle: true,
  format: 'iife',
  globalName: 'VoiceOutput',
  platform: 'browser',
  write: false,
});

const tick = async (n = 20): Promise<void> => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

/** Generate a realistic speech-like voiced waveform (multi-harmonic @ 16 kHz, moderate ZCR ~0.04). */
function speechWave(samples: number, amp = 0.14): Float32Array {
  const out = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    const t = i / 16_000;
    out[i] = amp * (0.65 * Math.sin(2 * Math.PI * 190 * t) + 0.35 * Math.sin(2 * Math.PI * 520 * t));
  }
  return out;
}

/** Generate high-ZCR hiss/click noise outside typical speech band. */
function highZcrHiss(samples: number, amp = 0.12): Float32Array {
  const out = new Float32Array(samples);
  for (let i = 0; i < samples; i++) out[i] = (i % 2 === 0 ? 1 : -1) * amp;
  return out;
}

// ── SpeechTextChunker & Markdown sanitization ──────────────────────────────

test('SpeechTextChunker streams first clause early, preserves abbreviations/decimals, and cleans Markdown', () => {
  const chunker = new SpeechTextChunker();
  // First sentence arrives across token deltas; should flush promptly at sentence stop.
  assert.deepEqual(chunker.pushDelta('**Hello** '), []);
  assert.deepEqual(chunker.pushDelta('from [Tendriller](https://tendriller.dev)! '), ['Hello from Tendriller!']);
  assert.equal(chunker.chunkCount, 1);

  // Should NOT split at decimal "3.14" or abbreviation "Dr."
  assert.deepEqual(chunker.pushDelta('Dr. Ada checked pi = 3.14 today. '), ['Dr. Ada checked pi = 3.14 today.']);
  assert.equal(chunker.chunkCount, 2);

  // Fenced code blocks arriving incrementally emit one concise spoken cue instead of raw syntax.
  assert.deepEqual(chunker.pushDelta('Here is an example:\n```ts\nconst x = 1;\n'), [
    'Here is an example:',
    "I've included a code snippet.",
  ]);
  assert.deepEqual(chunker.pushDelta('console.log(x);\n```\nAll done'), []);
  assert.deepEqual(chunker.finish(), ['All done']);
  assert.ok(chunker.spokenText.includes('Hello from Tendriller!'));
  assert.ok(!chunker.spokenText.includes('console.log'));
});

test('SpeechTextChunker updateFullText handles snapshot streams without duplicating earlier sentences', () => {
  const chunker = new SpeechTextChunker();
  assert.deepEqual(chunker.updateFullText('First sentence is ready. '), ['First sentence is ready.']);
  // Duplicate frame produces nothing
  assert.deepEqual(chunker.updateFullText('First sentence is ready. '), []);
  // Shorter/stale frame produces nothing
  assert.deepEqual(chunker.updateFullText('First sentence'), []);
  // Extended snapshot flushes only the new sentence
  assert.deepEqual(
    chunker.updateFullText('First sentence is ready. Second sentence arrived cleanly. '),
    ['Second sentence arrived cleanly.'],
  );
  assert.deepEqual(chunker.finish(), []);
});

test('SpeechTextChunker follows a snapshot rewritten in the part not spoken yet', () => {
  const chunker = new SpeechTextChunker({ firstSentenceMinChars: 10 });
  assert.deepEqual(chunker.updateFullText('First sentence is ready. Now the old endi'), ['First sentence is ready.']);
  assert.deepEqual(chunker.updateFullText('First sentence is ready. Now the new ending reads cleanly. '), ['Now the new ending reads cleanly.']);
});

test('sanitizeForSpeech removes markdown syntax, URLs, and code fences cleanly', () => {
  const cleaned = sanitizeForSpeech('## Summary\n- Check [the docs](https://example.com) or https://foo.bar/baz\n```js\nfoo()\n```');
  assert.ok(cleaned.includes('Summary'));
  assert.ok(cleaned.includes('the docs'));
  assert.ok(cleaned.includes('a link'));
  assert.ok(cleaned.includes("I've included a code snippet."));
  assert.ok(!cleaned.includes('https://'));
  assert.ok(!cleaned.includes('foo()'));
});

// ── BargeInDetector, Self-Echo Guard & Stop-Command Detection ──────────────

test('BargeInDetector ducks on onset, recovers on brief coughs/clicks, and confirms sustained speech with pre-roll', () => {
  const det = new BargeInDetector({ startupGraceMs: 0, onsetMs: 80, confirmMs: 240, recoverSilenceMs: 120, preRollMs: 200 });

  // 1. High-ZCR click / hiss should never trigger duck or interrupt.
  const hissRes = det.push(highZcrHiss(320 * 10, 0.25), 0);
  assert.equal(hissRes.event, 'none');
  assert.equal(det.currentStage, 'idle');

  // 2. Brief cough (100 ms = 5 frames >= onsetMs 80 ms, < confirmMs 240 ms) enters suspect -> duck...
  const cough = det.push(speechWave(320 * 5, 0.14), 0.1);
  assert.equal(cough.event, 'duck');
  assert.equal(det.currentStage, 'suspect');

  // ...and recovers cleanly back to idle -> unduck when followed by silence!
  const recover = det.push(new Float32Array(320 * 8), 0.1);
  assert.equal(recover.event, 'unduck');
  assert.equal(det.currentStage, 'idle');

  // 3. Speaker echo guard: when assistant outputLevel is loud (0.9) and mic RMS is low bleed (0.12 < 0.9*0.30=0.27), ignore.
  const bleed = det.push(speechWave(320 * 20, 0.12), 0.9);
  assert.equal(bleed.event, 'none');
  assert.equal(det.currentStage, 'idle');

  // 4. Sustained real user speech (> threshold for >= 240 ms) confirms hard interrupt with pre-roll PCM!
  const onset = det.push(speechWave(320 * 5, 0.22), 0.2);
  assert.equal(onset.event, 'duck');
  const confirmed = det.push(speechWave(320 * 10, 0.22), 0.2);
  assert.equal(confirmed.event, 'interrupt');
  assert.equal(det.currentStage, 'confirmed');
  assert.ok(confirmed.preRollPcm && confirmed.preRollPcm.length >= 320 * 12, 'pre-roll + onset PCM should be preserved');
});

test('isLikelySelfEcho blocks speaker echo while preserving explicit stop commands and novel user speech', () => {
  const recent = 'The server is running on port 8080 and all health checks are passing right now.';
  assert.equal(isLikelySelfEcho('running on port 8080', recent), true);
  assert.equal(isLikelySelfEcho('all health checks are passing', recent), true);
  assert.equal(isLikelySelfEcho('stop', recent), false);
  assert.equal(isLikelySelfEcho('wait make it blue instead', recent), false);
  // Even if assistant said "stop", single-word "stop" still interrupts.
  assert.equal(isLikelySelfEcho('stop', 'You can stop the container anytime.'), false);
});

test('isStopOnlyCommand distinguishes pure silence requests from steering prompts', () => {
  assert.equal(isStopOnlyCommand('Stop'), true);
  assert.equal(isStopOnlyCommand('hold on.'), true);
  assert.equal(isStopOnlyCommand('Never mind!'), true);
  assert.equal(isStopOnlyCommand('be quiet'), true);
  assert.equal(isStopOnlyCommand('wait, actually switch to Postgres'), false);
  assert.equal(isStopOnlyCommand('stop the build and run tests'), false);
});

// ── Streaming SpeechOutput (PhononTTS gapless scheduling + ducking + interrupt) ──

test('createSpeechOutput.beginStream schedules PhononTTS segments gaplessly through GainNode and supports ducking + interrupt', async () => {
  const events: Array<{ type: string; value: Record<string, unknown> }> = [];
  const spokenSegments: string[] = [];
  const scheduledTimes: number[] = [];
  const stoppedSources: number[] = [];
  const gainRamps: Array<{ value: number; time: number }> = [];
  let ctxNow = 0;

  class MockGainNode {
    gain = {
      value: 1,
      cancelScheduledValues() {},
      setValueAtTime(v: number) { this.value = v; },
      linearRampToValueAtTime(v: number, t: number) { this.value = v; gainRamps.push({ value: v, time: t }); },
    };
    connect() {}
  }
  class MockAudioContext {
    state = 'running';
    destination = {};
    get currentTime() { return ctxNow; }
    async resume() { this.state = 'running'; }
    async close() { this.state = 'closed'; }
    createGain() { return new MockGainNode(); }
    createBuffer(_ch: number, len: number, rate: number) {
      return { duration: len / rate, copyToChannel() {} };
    }
    createBufferSource() {
      const idx = scheduledTimes.length;
      return {
        buffer: null as { duration: number } | null,
        onended: null as (() => void) | null,
        connect() {},
        disconnect() {},
        start(when: number) { scheduledTimes.push(when); },
        stop() { stoppedSources.push(idx); },
      };
    }
  }

  const fakePhononModule = {
    PhononTTS: class {
      sampleRate = 24_000;
      static async load() { return new this(); }
      stream(text: string, opts?: { signal?: AbortSignal }) {
        spokenSegments.push(text);
        const done = Promise.resolve({ cancelled: false });
        const iter = (async function* () {
          for (let i = 0; i < 2; i++) {
            if (opts?.signal?.aborted) break;
            yield new Float32Array(2400).fill(0.15); // 100 ms per chunk
            await Promise.resolve();
          }
        })();
        return Object.assign(iter, { done, cancel() {} });
      }
      dispose() {}
    },
  };

  const doc = new EventTarget();
  const win = Object.assign(new EventTarget(), {
    setTimeout,
    clearTimeout,
    AudioContext: MockAudioContext,
    Worker: class {},
    WebAssembly: {},
  });
  const context: Record<string, unknown> = {
    window: win,
    document: doc,
    navigator: { language: 'en-US' },
    location: { href: 'https://test.example/page/' },
    AudioContext: MockAudioContext,
    Worker: class {},
    WebAssembly: {},
    Float32Array,
    URL,
    DOMException,
    AbortController,
    setTimeout,
    clearTimeout,
  };
  runInNewContext(outputBuilt.outputFiles[0].text, context);
  const { createSpeechOutput } = (context as { VoiceOutput: typeof import('../src/voice/output.ts') }).VoiceOutput;

  let prefsState = { audio: true, language: 'en-US', voice: 'neural' as const, wakePhrase: 'Hey Jarvis', wakeMode: 'wakeword' as const };
  const prefs = {
    get: () => ({ ...prefsState }),
    update: (p: Partial<typeof prefsState>) => { prefsState = { ...prefsState, ...p }; },
    on: () => () => {},
    dispose() {},
  };

  const output = createSpeechOutput(
    'https://test.example/runtime/',
    { on: () => () => {}, emit: (type, value) => events.push({ type, value: value as Record<string, unknown> }) },
    prefs,
    async () => fakePhononModule as unknown as typeof import('phonon-tts'),
  );
  await output.enable();

  const stream = output.beginStream();
  stream.push('Hello there from streaming speech. ');
  await tick(30);
  assert.deepEqual(spokenSegments, ['Hello there from streaming speech.']);
  assert.equal(scheduledTimes.length, 2);
  assert.ok(output.speaking);
  assert.ok(output.outputLevel > 0);

  // Soft-duck and unduck ramp gain smoothly.
  output.setDucking(true);
  assert.ok(gainRamps.some(r => r.value < 0.3));
  output.setDucking(false);
  assert.ok(gainRamps.some(r => r.value === 1));

  // Push second sentence while first is still playing -> scheduled seamlessly behind first!
  stream.push('Second sentence flows right after. ');
  await tick(30);
  assert.equal(spokenSegments.length, 2);
  assert.equal(scheduledTimes.length, 4);
  assert.ok(scheduledTimes[2]! >= scheduledTimes[1]! + 0.09, 'second segment should schedule gaplessly after first');

  // Interrupt mid-stream emits interrupted:true and stops playback cleanly.
  output.interrupt();
  assert.equal(output.speaking, false);
  assert.ok(events.some(e => e.type === 'tts_speaking' && e.value.interrupted === true));

  output.dispose();
});

// ── ChatStreamController (rooms, speech streaming, dedup, bilateral interrupt) ──

test('ChatStreamController streams relays and signals to speech, deduplicates durable commits, and broadcasts agent/interrupt', async () => {
  let currentRoom = 'main';
  let autoSpeak = true;
  let clock = 1_000;
  const snapshots: Array<readonly { id: string; text: string; status?: string }[]> = [];
  const interruptSignals: Array<Record<string, unknown>> = [];
  const speechEvents: string[] = [];

  const makeMockSpeechStream = (): SpeechOutputStream => {
    let active = true;
    let spoken = '';
    return {
      get active() { return active; },
      get spokenText() { return spoken; },
      push(delta: string) { spoken += delta; speechEvents.push(`push:${delta}`); },
      update(full: string) { spoken = full; speechEvents.push(`update:${full}`); },
      end() { active = false; speechEvents.push('end'); },
      abort() { active = false; speechEvents.push('abort'); },
    };
  };

  const controller = new ChatStreamController({
    getRoom: () => currentRoom,
    isAutoSpeak: () => autoSpeak,
    openSpeechStream: () => makeMockSpeechStream(),
    sendInterruptSignal: payload => { interruptSignals.push(payload); },
    onChange: next => { snapshots.push(next.map(s => ({ id: s.id, text: s.text, status: s.status }))); },
    staleMs: 10_000,
    now: () => clock,
  });

  // 1. Streaming relay (@cloud) pushes live deltas straight into speech and UI.
  const relay = controller.beginRelayStream({ requestId: 'req-1', senderHandle: 'cloud', room: 'main', replyTo: 'req-1' });
  relay.pushDelta('Hello ');
  await tick();
  relay.pushDelta('world!');
  await tick();
  assert.equal(controller.snapshot().length, 1);
  assert.equal(controller.snapshot()[0]!.text, 'Hello world!');
  assert.ok(speechEvents.some(e => e.includes('Hello')));
  relay.finish('Hello world!');
  assert.equal(controller.snapshot().length, 0);
  assert.ok(speechEvents.includes('end'));

  // 2. Durable commit of the same reply must NOT double-speak!
  const dedup = controller.reconcileDurableMessage({
    id: 'msg-1',
    replyTo: 'req-1',
    senderHandle: 'cloud',
    role: 'agent',
    text: 'Hello world!',
  });
  assert.equal(dedup.alreadyHandledForSpeech, true);
  assert.equal(dedup.unspokenTail, '');

  // 3. Signal stream in another room is filtered out of "main".
  controller.handleSignalFrame('agent-key', 'codex', {
    messageOperationId: 'op-2',
    room: 'other',
    text: 'In other room',
    seq: 1,
  });
  assert.equal(controller.snapshot('main').length, 0);
  assert.equal(controller.snapshot('other').length, 1);

  // 4. Signal stream in current room with out-of-order seq rejection + bilateral user_speech interruption.
  controller.handleSignalFrame('agent-key', 'codex', {
    messageOperationId: 'op-3',
    messageAuthor: 'user-key',
    room: 'main',
    text: 'Sure, let me explain how',
    seq: 2,
  });
  await tick();
  // Stale seq=1 ignored
  controller.handleSignalFrame('agent-key', 'codex', {
    messageOperationId: 'op-3',
    room: 'main',
    text: 'Stale frame',
    seq: 1,
  });
  assert.equal(controller.snapshot('main')[0]!.text, 'Sure, let me explain how');

  const interruptedCount = controller.interruptAll('user_speech');
  assert.ok(interruptedCount >= 1);
  assert.ok(speechEvents.includes('abort'));
  assert.ok(interruptSignals.some(s => s.messageOperationId === 'op-3' && s.reason === 'user_speech'));

  // Late durable message for the interrupted reply should NOT restart speech!
  const late = controller.reconcileDurableMessage({
    id: 'msg-3',
    replyTo: 'op-3',
    senderHandle: 'codex',
    role: 'agent',
    text: 'Sure, let me explain how everything works.',
  });
  assert.equal(late.alreadyHandledForSpeech, true);

  currentRoom = 'other';
  autoSpeak = false;
  clock += 20_000;
  controller.dispose();
});

test('ChatStreamController unified speech pipeline queues non-streamed durable replies and drains cleanly', async () => {
  const spoken: Array<{ text: string; immediate: boolean }> = [];
  let speaking = false;

  const controller = new ChatStreamController({
    getRoom: () => 'main',
    isAutoSpeak: () => true,
    isSpeaking: () => speaking,
    openSpeechStream: () => null,
    speakText: (text, opts) => {
      speaking = true;
      spoken.push({ text, immediate: Boolean(opts?.immediate) });
      return true;
    },
    onChange: () => {},
  });

  // Two non-streamed durable replies arrive back-to-back: first speaks immediately, second queues.
  controller.handleDurableAgentMessage({ id: 'm1', role: 'agent', text: 'First reply.' }, true);
  await tick();
  controller.handleDurableAgentMessage({ id: 'm2', role: 'agent', text: 'Second reply.' }, true);
  await tick();
  assert.deepEqual(spoken, [{ text: 'First reply.', immediate: false }]);

  // When first reply finishes speaking, onSpeechCompleted pumps the second reply.
  speaking = false;
  assert.equal(controller.onSpeechCompleted(), true);
  await tick();
  assert.deepEqual(spoken, [
    { text: 'First reply.', immediate: false },
    { text: 'Second reply.', immediate: false },
  ]);

  // Queue is now empty.
  speaking = false;
  assert.equal(controller.onSpeechCompleted(), false);

  // Manual read-aloud speaks immediately.
  controller.speakNow('Read aloud now');
  await tick();
  assert.equal(spoken.at(-1)?.text, 'Read aloud now');
  assert.equal(spoken.at(-1)?.immediate, true);

  controller.dispose();
});

// ── Replies whose voice opens late, fails, or is stopped on its own ──

function speechHarness(openSpeechStream: () => Promise<SpeechOutputStream | null>) {
  let clock = 1_000;
  const spoken: string[] = [];
  const snapshots: string[][] = [];
  const controller = new ChatStreamController({
    getRoom: () => 'main',
    isAutoSpeak: () => true,
    openSpeechStream,
    speakText: text => { spoken.push(text); return true; },
    sendInterruptSignal() {},
    onChange: next => { snapshots.push(next.map(stream => stream.id)); },
    staleMs: 10_000,
    now: () => clock,
  });
  return { controller, spoken, snapshots, advance(ms: number) { clock += ms; } };
}

function recordingStream(log: string[]): SpeechOutputStream {
  return {
    active: true, spokenText: '',
    push(delta) { log.push(`push:${delta}`); },
    update(text) { log.push(`update:${text}`); },
    end() { log.push('end'); },
    abort() { log.push('abort'); },
  };
}

test('a reply that finishes while the voice is still opening is spoken once', async () => {
  const log: string[] = [];
  let open!: (stream: SpeechOutputStream | null) => void;
  const h = speechHarness(() => new Promise(resolve => { open = resolve; }));
  const relay = h.controller.beginRelayStream({ requestId: 'r1', senderHandle: 'cloud' });
  relay.pushDelta('Short answer.');
  relay.finish('Short answer.');
  h.controller.handleDurableAgentMessage({ id: 'm1', replyTo: 'r1', senderHandle: 'cloud', role: 'agent', text: 'Short answer.' }, true);
  open(recordingStream(log));
  await tick();
  assert.deepEqual(log, ['update:Short answer.', 'end']);
  assert.deepEqual(h.spoken, []);
  h.controller.dispose();
});

test('a reply whose voice could not open is spoken from its saved message', async () => {
  for (const savedFirst of [true, false]) {
    let open!: (stream: SpeechOutputStream | null) => void;
    const h = speechHarness(() => new Promise(resolve => { open = resolve; }));
    const relay = h.controller.beginRelayStream({ requestId: 'r1', senderHandle: 'cloud' });
    relay.pushDelta('Short answer.');
    relay.finish('Short answer.');
    const save = () => h.controller.handleDurableAgentMessage({ id: 'm1', replyTo: 'r1', senderHandle: 'cloud', role: 'agent', text: 'Short answer.' }, true);
    if (savedFirst) save();
    open(null);
    await tick();
    if (!savedFirst) save();
    await tick();
    assert.deepEqual(h.spoken, ['Short answer.'], savedFirst ? 'message first' : 'voice failure first');
    h.controller.dispose();
  }
});

test('a second saved reply to the same request is spoken on its own', async () => {
  const h = speechHarness(async () => recordingStream([]));
  const relay = h.controller.beginRelayStream({ requestId: 'r1', senderHandle: 'cloud' });
  relay.pushDelta('First part.');
  await tick();
  const message = { replyTo: 'r1', senderHandle: 'cloud', role: 'agent' as const };
  h.controller.handleDurableAgentMessage({ id: 'm1', ...message, text: 'First part.' }, true);
  h.controller.handleDurableAgentMessage({ id: 'm2', ...message, text: 'One more thing.' }, true);
  await tick();
  assert.deepEqual(h.spoken, ['One more thing.']);
  h.controller.dispose();
});

test('an interrupted stream without a message id stays stopped until that agent starts another', async () => {
  const h = speechHarness(async () => null);
  h.controller.handleSignalFrame('agent', 'codex', { text: 'A long expl', seq: 4 });
  assert.equal(h.controller.interrupt('sig:agent'), true);
  assert.equal(h.controller.interrupt('sig:agent'), false, 'already interrupted');
  h.controller.handleSignalFrame('agent', 'codex', { text: 'A long explanation', seq: 5 });
  assert.equal(h.controller.snapshot()[0]?.status, 'interrupted');
  h.controller.handleSignalFrame('agent', 'codex', { text: 'A new reply', seq: 1 });
  assert.deepEqual(h.controller.snapshot().map(({ text, status }) => ({ text, status })), [{ text: 'A new reply', status: 'streaming' }]);
  h.controller.dispose();
});

test('a relay that thinks for long stays visible and interruptible; a silent signal stream is swept', async () => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  try {
    const h = speechHarness(async () => null);
    const relay = h.controller.beginRelayStream({ requestId: 'slow', senderHandle: 'cloud' });
    h.controller.handleSignalFrame('agent', 'codex', { text: 'Gone quiet', seq: 1 });
    h.advance(60_000);
    mock.timers.tick(10_000);
    assert.deepEqual(h.controller.snapshot().map(stream => stream.id), ['relay:slow']);
    relay.pushDelta('Finally.');
    assert.equal(h.controller.snapshot()[0]?.text, 'Finally.');
    assert.equal(h.controller.interruptAll('user_stop'), 1);
    assert.equal(relay.signal.aborted, true);
    h.controller.dispose();
  } finally { mock.timers.reset(); }
});

test('talking over the room silences a reply to somebody else and interrupts only the replies to this person', async () => {
  const log: string[] = [];
  const signals: string[] = [];
  const controller = new ChatStreamController({
    getRoom: () => 'main',
    isOwnMessage: author => author === 'me',
    isAutoSpeak: () => true,
    openSpeechStream: async () => recordingStream(log),
    speakText: text => { log.push(`speak:${text}`); return true; },
    sendInterruptSignal(payload) { signals.push(String(payload.messageOperationId)); },
    onChange() {},
  });
  controller.handleSignalFrame('agent', 'codex', { messageOperationId: 'theirs', messageAuthor: 'them', text: 'For them', seq: 1 });
  controller.handleSignalFrame('agent', 'codex', { messageOperationId: 'mine', messageAuthor: 'me', text: 'For me', seq: 1 });
  await tick();
  assert.equal(controller.interruptAll('user_speech'), 1);
  assert.deepEqual(signals, ['mine']);
  assert.equal(log.filter(entry => entry === 'abort').length, 2, 'both stop being spoken here');
  assert.equal(controller.hasActiveStreams, false);
  controller.handleSignalFrame('agent', 'codex', { messageOperationId: 'theirs', messageAuthor: 'them', text: 'For them, and more', seq: 2 });
  assert.equal(controller.snapshot().find(stream => stream.replyTo === 'theirs')?.text, 'For them, and more');
  controller.handleDurableAgentMessage({ id: 'm', replyTo: 'theirs', senderHandle: 'codex', role: 'agent', text: 'For them, and more.' }, true);
  await tick();
  assert.equal(log.some(entry => entry.startsWith('speak:')), false, 'the saved message is not read out after all');
  controller.dispose();
});

test('the barge-in monitor holds the microphone lease for as long as it can hold a stream', async () => {
  const track = { readyState: 'live', stop() { this.readyState = 'ended'; } };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  let released = 0, grant!: (value: unknown) => void;
  const lease = { release() { released++; }, settled: Promise.resolve() };
  class Node { port = { postMessage() {}, close() {}, onmessage: null }; connect() {} disconnect() {} }
  class Context {
    state = 'running'; destination = {}; audioWorklet = { addModule: async () => {} };
    async resume() {} async close() {}
    createMediaStreamSource() { return new Node(); }
  }
  const names = ['window', 'navigator', 'AudioWorkletNode'] as const;
  const before = names.map(name => Object.getOwnPropertyDescriptor(globalThis, name));
  const provide = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  provide('window', { AudioContext: Context });
  provide('AudioWorkletNode', Node);
  provide('navigator', { mediaDevices: { getUserMedia: () => new Promise(resolve => { grant = resolve; }) } });
  try {
    const microphone: boolean[] = [];
    const monitor: BargeInMonitor = new BargeInMonitor({
      acquire: async () => lease, onMicrophone: () => microphone.push(monitor.microphoneActive),
      onDuck() {}, onInterrupt() {}, getOutputLevel: () => 0, isOutputSpeaking: () => true,
    });
    const first = monitor.start('/worklet.js'); await tick();
    monitor.stop(); await tick();
    assert.equal(released, 0, 'the permission request is still open');
    grant(stream); assert.equal(await first, false);
    assert.equal(track.readyState, 'ended'); assert.equal(released, 1); assert.deepEqual(microphone, []);
    track.readyState = 'live';
    const second = monitor.start('/worklet.js'); await tick(); grant(stream);
    assert.equal(await second, true); assert.equal(released, 1);
    monitor.stop();
    assert.equal(track.readyState, 'ended'); assert.equal(released, 2); assert.deepEqual(microphone, [true, false]);
  } finally {
    names.forEach((name, index) => { const was = before[index]; if (was) Object.defineProperty(globalThis, name, was); else Reflect.deleteProperty(globalThis, name); });
  }
});
