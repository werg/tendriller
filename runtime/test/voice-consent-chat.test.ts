import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from '../../scripts/lib/esbuild.ts';

interface Handlers {
  onstart?: () => void;
  onend?: () => void;
}

const built = await build({
  entryPoints: [new URL('../src/voice/index.ts', import.meta.url).pathname],
  bundle: true,
  format: 'iife',
  globalName: 'Voice',
  platform: 'browser',
  write: false,
});
const tick = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

function setup(options: Record<string, unknown> = {}) {
  const spoken: string[] = [];
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  const settings = new Map<string, string>();
  let starts = 0;
  const win = Object.assign(new EventTarget(), {
    setTimeout, clearTimeout,
    speechSynthesis: {
      speaking: false,
      speak(utterance: { text: string; onstart?: () => void; onend?: () => void }) {
        this.speaking = true;
        spoken.push(utterance.text);
        utterance.onstart?.();
        utterance.onend?.();
        this.speaking = false;
      },
      cancel() { this.speaking = false; },
    },
  });
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  class Recognition extends EventTarget {
    processLocally = false;
    start() { starts++; (this as Handlers).onstart?.(); }
    abort() { (this as Handlers).onend?.(); }
    static async available() { return 'available'; }
    static async install() { return true; }
  }
  Object.assign(win, { SpeechRecognition: Recognition });
  const runtime = {
    identity: { page: 'chat-page', base: 'https://test.example/page/' },
    assetUrl: (path: string) => new URL(path, 'https://test.example/runtime/').href,
    on(type: string, listener: (payload: unknown) => void) {
      if (!handlers.has(type)) handlers.set(type, new Set());
      handlers.get(type)!.add(listener);
      return () => handlers.get(type)!.delete(listener);
    },
  };
  let locked = false;
  const locks = {
    async request(_name: string, _opts: unknown, cb: (lock: object | null) => unknown) {
      if (locked) return cb(null);
      locked = true;
      try { return await cb({ name: 'tendriller-microphone' }); } finally { locked = false; }
    },
  };
  const context: Record<string, unknown> = {
    window: win, document: doc,
    navigator: { language: 'en-US', locks },
    location: { href: runtime.identity.base },
    localStorage: { getItem: (k: string) => settings.get(k) || null, setItem: (k: string, v: string) => settings.set(k, v) },
    SpeechSynthesisUtterance: class { text: string; constructor(text: string) { this.text = text; } },
    URL, DOMException, AbortController, setTimeout, clearTimeout,
    fetch: async () => { throw Error('No fetch expected'); },
  };
  runInNewContext(built.outputFiles[0].text, context);
  const loaded = context as typeof context & { Voice: typeof import('../src/voice/index.ts') };
  const statuses: Array<{ kind?: string; speaking?: boolean }> = [];
  const voice = loaded.Voice.createVoice(runtime as unknown as Parameters<typeof loaded.Voice.createVoice>[0], {
    transcript: () => {},
    status: s => statuses.push(s as { kind?: string; speaking?: boolean }),
    ...options,
  });
  return {
    voice, spoken, statuses,
    get starts() { return starts; },
    emit(type: string, payload: unknown) { for (const fn of handlers.get(type) || []) fn(payload); },
  };
}

test('consentMode auto grants immediately without callback and supports autoOutput', async () => {
  const env = setup({ consentMode: 'auto', autoOutput: 'browser' });
  assert.equal(env.voice.consentMode, 'auto');
  assert.equal(env.voice.muted, false);
  env.voice.speak('Hello right away');
  await tick();
  assert.deepEqual(env.spoken, ['Hello right away']);
  assert.ok(env.statuses.some(s => s.kind === 'output' && s.speaking === true));
  assert.ok(env.statuses.some(s => s.kind === 'output' && s.speaking === false));
  assert.equal(await env.voice.startWake({ phrase: 'Hey agent', mode: 'local' }), true);
  assert.equal(env.starts, 1);
  env.voice.dispose();
});

test('explicit consent modes require a callback and revocation invalidates a pending decision', async () => {
  for (const consentMode of ['session', 'prompt']) {
    assert.throws(() => setup({ consentMode }), /require a consent callback/);
  }
  let approve!: (v: boolean) => void;
  const env = setup({ consentMode: 'session', consent: () => new Promise(resolve => { approve = resolve; }) });
  const starting = env.voice.startWake({ phrase: 'Hey agent', mode: 'local' });
  env.voice.revokeConsent();
  approve(true);
  assert.equal(await starting, false);
  assert.equal(env.starts, 0);
  env.voice.dispose();
});

test('consentMode session asks once per purpose/engine instead of per utterance, and clears on sensors_stopped or revokeConsent', async () => {
  let consentCalls = 0;
  const env = setup({
    consentMode: 'session',
    consent() { consentCalls++; return true; },
  });
  assert.equal(await env.voice.startWake({ phrase: 'Hey agent', mode: 'local' }), true);
  env.voice.stopWake();
  assert.equal(await env.voice.startWake({ phrase: 'Hey agent', mode: 'local' }), true);
  assert.equal(consentCalls, 1);
  env.emit('sensors_stopped', { count: 1 });
  assert.equal(await env.voice.startWake({ phrase: 'Hey agent', mode: 'local' }), true);
  assert.equal(consentCalls, 2);
  env.voice.stopWake();
  env.voice.revokeConsent();
  assert.equal(await env.voice.startWake({ phrase: 'Hey agent', mode: 'local' }), true);
  assert.equal(consentCalls, 3);
  env.voice.dispose();
});
