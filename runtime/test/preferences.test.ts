import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../../scripts/lib/esbuild.ts';
import { fake } from '../../scripts/test/helpers/fake.ts';

const compiled = await build({ entryPoints: [new URL('../src/voice/preferences.ts', import.meta.url).pathname], bundle: true, format: 'esm', platform: 'node', write: false });
const { createPreferences } = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`) as {
  createPreferences(page: string): {
    get(): { audio: boolean; language: string; voice: string; wakeMode: string };
    update(patch: Record<string, unknown>): void;
    on(cb: (value: { voice: string }) => void): () => void;
  };
};

function environment() {
  const saved = new Map<string, string>();
  Object.assign(globalThis, { window: new EventTarget() });
  globalThis.localStorage = fake({
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => { saved.set(key, value); },
  });
  return {
    saved,
    event(key: string, value: string) { window.dispatchEvent(Object.assign(new Event('storage'), { key, newValue: value })); },
  };
}

test('voice settings are page-local and muted by default, without presentation vocabulary', () => {
  const env = environment(), a = createPreferences('A'), b = createPreferences('B');
  a.update({ audio: true, language: 'de-de', voice: 'neural' });
  assert.equal(a.get().language, 'de-DE'); assert.equal(b.get().audio, false);
  assert.deepEqual(createPreferences('A').get(), { ...a.get(), audio: false });
  assert.equal((JSON.parse(env.saved.get('tendril:voice:A:preferences')!) as { audio?: boolean }).audio, undefined);
  assert.deepEqual([...env.saved.keys()], ['tendril:voice:A:preferences']);
  a.get().audio = false; assert.equal(a.get().audio, true);
  assert.equal(b.get().wakeMode, 'model');
  assert.throws(() => a.update({ textSize: 'large' }), /Unknown preference/);
});

test('another tab cannot change a live adapter\'s engine or session consent', () => {
  const env = environment(), a = createPreferences('A'), observed: Array<{ voice: string }> = [];
  const off = a.on(value => { observed.push(value); value.voice = 'browser'; });
  env.event('tendril:voice:B:preferences', JSON.stringify({ audio: true })); assert.equal(observed.length, 0);
  env.event('tendril:voice:A:preferences', JSON.stringify({ audio: true, voice: 'neural' }));
  assert.equal(a.get().audio, false); assert.equal(a.get().voice, 'browser'); assert.equal(observed.length, 0);
  a.update({ audio: true }); assert.equal(observed.length, 1); assert.equal(a.get().audio, true);
  off(); a.update({ audio: false }); assert.equal(observed.length, 1);
});
