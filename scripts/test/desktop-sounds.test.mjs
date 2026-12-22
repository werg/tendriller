// Desktop sounds (desktop-sounds.mjs) are off until the visitor turns them on, never queue while
// the browser keeps audio suspended, and remember the choice; the theme setting follows the system.
import assert from 'node:assert/strict';
import test from 'node:test';
import { SCHEME, createSounds } from '../../docs/tutorial/templates/desktop/desktop-sounds.mjs';
import { resolveTheme } from '../../docs/tutorial/templates/desktop/appearance.mjs';
import { setSoundPlayer, sound } from '../../docs/tutorial/templates/desktop/desktop-design.mjs';
import { fake } from './helpers/fake.mjs';

const memory = (init = {}) => { const m = new Map(Object.entries(init)); return { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), m }; };
function fakeAudio(/** @type {AudioContextState} */ state = 'running') {
  const ctx = { state, currentTime: 0, started: [], resumed: 0, destination: {},
    resume() { this.resumed++; return Promise.resolve(); },
    createGain: () => ({ gain: { setValueAtTime() { return {}; }, linearRampToValueAtTime() { return {}; }, exponentialRampToValueAtTime() { return {}; } }, connect: d => d }),
    createOscillator: () => ({ frequency: {}, connect: g => g, start(t) { ctx.started.push([this.type, this.frequency.value, t]); }, stop() {} }) };
  return ctx;
}

test('off by default: nothing plays and no audio context is made', () => {
  let made = 0;
  const sounds = createSounds({ storage: memory(), audio: () => { made++; return fake(fakeAudio()); } });
  assert.equal(sounds.enabled, false);
  assert.equal(sounds.play('open'), false);
  assert.equal(made, 0);
});

test('turning sounds on plays a sample, remembers the choice, and each sound plays its notes', () => {
  const storage = memory();
  const ctx = fakeAudio();
  const sounds = createSounds({ storage, audio: () => fake(ctx) });
  sounds.setEnabled(true);
  assert.equal(storage.m.get('chronolog.desktop.sounds'), 'on');
  assert.deepEqual(ctx.started, [['triangle', 880, 0], ['triangle', 1318.5, .07]]);
  ctx.currentTime = 1;
  assert.equal(sounds.play('error'), true);
  assert.deepEqual(ctx.started.slice(2).map(([, f]) => f), SCHEME.error.notes.map(([f]) => f));
  // Two events in the same instant make one sound.
  assert.equal(sounds.play('open'), false);
  assert.equal(sounds.play('nonsense'), false);
  // The next visit starts with sounds on; turning them off is remembered too.
  assert.equal(createSounds({ storage, audio: () => fake(ctx) }).enabled, true);
  sounds.setEnabled(false);
  assert.equal(storage.m.get('chronolog.desktop.sounds'), 'off');
  ctx.currentTime = 2;
  assert.equal(sounds.play('open'), false);
});

test('while the browser keeps audio suspended, a sound is skipped, not queued', () => {
  const ctx = fakeAudio('suspended');
  const sounds = createSounds({ storage: memory({ 'chronolog.desktop.sounds': 'on' }), audio: () => fake(ctx) });
  assert.equal(sounds.play('notify'), false);
  assert.deepEqual(ctx.started, []);
  assert.equal(ctx.resumed, 1);
});

test('the design system plays through the registered player, and is silent without one', () => {
  const heard = [];
  setSoundPlayer(name => heard.push(name));
  sound('error');
  setSoundPlayer(null);
  sound('open');
  setSoundPlayer(() => { throw new Error('no audio'); });
  assert.doesNotThrow(() => sound('open'));
  setSoundPlayer(null);
  assert.deepEqual(heard, ['error']);
});

test('the theme follows the system unless light or dark is chosen', () => {
  assert.equal(resolveTheme('system', true), 'dark');
  assert.equal(resolveTheme(null, false), 'light');
  assert.equal(resolveTheme('light', true), 'light');
  assert.equal(resolveTheme('dark', false), 'dark');
  assert.equal(resolveTheme('sepia', true), 'dark');
});
