// Freedoom's sound (doom-sound.mjs): the WAD's DMX lumps decode to samples, and a sound's volume
// and pan follow Doom's own mixing from where the viewed marine stands and faces.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSoundPlayer, decodeDmx, soundMix, wadSounds } from '../../docs/tutorial/templates/desktop/doom-sound.mjs';
import { fake } from './helpers/fake.mjs';

// A DMX lump: format 3, rate, count (samples plus 32 padding bytes), 16 pad, samples, 16 pad
function dmx(rate, samples) {
  const bytes = new Uint8Array(8 + 32 + samples.length);
  const view = new DataView(bytes.buffer);
  view.setUint16(0, 3, true);
  view.setUint16(2, rate, true);
  view.setUint32(4, samples.length + 32, true);
  bytes.fill(128, 8, 24);
  bytes.set(samples, 24);
  bytes.fill(128, 24 + samples.length);
  return bytes;
}
function wad(lumps) {
  const data = lumps.map(([, bytes]) => bytes);
  const size = data.reduce((n, b) => n + b.length, 0);
  const out = new Uint8Array(12 + size + lumps.length * 16);
  const view = new DataView(out.buffer);
  out.set([73, 87, 65, 68]);
  view.setUint32(4, lumps.length, true);
  view.setUint32(8, 12 + size, true);
  let at = 12;
  lumps.forEach(([name, bytes], i) => {
    out.set(bytes, at);
    const entry = 12 + size + i * 16;
    view.setUint32(entry, at, true);
    view.setUint32(entry + 4, bytes.length, true);
    out.set([...name].map(c => c.charCodeAt(0)), entry + 8);
    at += bytes.length;
  });
  return out;
}

test('the WAD\'s DS lumps decode as DMX sounds: rate and samples between the padding', () => {
  const pistol = dmx(11025, [128, 255, 0, 192]);
  const file = wad([['DSPISTOL', pistol], ['MAP01', new Uint8Array(4)], ['dsoof', dmx(22050, [64])]]);
  const lumps = wadSounds(file);
  assert.deepEqual([...lumps.keys()], ['DSPISTOL', 'DSOOF'], 'only sound lumps, by upper-case name');
  const { offset, size } = lumps.get('DSPISTOL');
  const sound = decodeDmx(file.subarray(offset, offset + size));
  assert.equal(sound.rate, 11025);
  assert.deepEqual([...sound.samples], [0, 127 / 128, -1, 0.5]);
  assert.equal(decodeDmx(Uint8Array.of(1, 0, 0x11, 0x2b, 5, 0, 0, 0)), null, 'not a DMX lump');
  const wrongFormat = pistol.slice();
  wrongFormat[0] = 2;
  assert.equal(decodeDmx(wrongFormat), null);
  assert.equal(wadSounds(Uint8Array.of(1, 2)).size, 0);
});

test('a sound is as loud and as far left or right as Doom mixes it for the viewed marine', () => {
  const east = { x: 0, y: 0, angle: 0 };
  assert.deepEqual(soundMix(east, null), { gain: 1, pan: 0 }, 'a sound without a place (the menu, a pickup)');
  assert.deepEqual(soundMix(east, { x: 0, y: 0 }), { gain: 1, pan: 0 }, 'the marine\'s own shot');
  assert.deepEqual(soundMix(east, { x: 100, y: 0 }), { gain: 1, pan: 0 }, 'close ahead: full volume, centred');
  assert.deepEqual(soundMix(east, { x: 0, y: 680 }), { gain: 0.5, pan: -0.75 }, 'to the left, half way to the clipping distance');
  assert.deepEqual(soundMix({ ...east, angle: 2 ** 31 }, { x: 0, y: 680 }), { gain: 0.5, pan: 0.75 }, 'facing west, the same sound is on the right');
  assert.equal(soundMix(east, { x: 1201, y: 0 }), null, 'out of earshot');
  // Doom's distance approximation: dx + dy - min/2
  assert.deepEqual(soundMix(east, { x: 400, y: 400 }), { gain: 0.577, pan: -0.53 }, 'ahead and to the left, 600 units away');
});

test('the player plays nothing until a gesture unlocks audio, and never more than eight voices', () => {
  const started = [];
  class FakeContext {
    state = /** @type {AudioContextState} */ ('suspended');
    destination = {};
    resume() { this.state = 'running'; return Promise.resolve(); }
    close() { return Promise.resolve(); }
    createBuffer(_channels, length, rate) { return { length, rate, copyToChannel() {} }; }
    createGain() { return { gain: { value: 0 }, connect: n => n }; }
    createStereoPanner() { return { pan: { value: 0 }, connect: n => n }; }
    createBufferSource() {
      const source = { connect: n => n, start() { started.push(source); }, stop() { source.stopped = true; } };
      return source;
    }
  }
  const player = createSoundPlayer({ wad: wad([['DSPISTOL', dmx(11025, [128, 200])]]), AudioContextClass: /** @type {typeof AudioContext} a partial one */ (fake(FakeContext)) });
  assert.equal(player.play([{ name: 'pistol' }], { x: 0, y: 0, angle: 0 }), 0, 'no context before a gesture');
  assert.equal(player.unlock(), true);
  assert.equal(player.running, true);
  assert.equal(player.play([{ name: 'pistol' }, { name: 'nosuch' }, { name: 'pistol', x: 5000, y: 0 }], { x: 0, y: 0, angle: 0 }), 1,
    'a known sound in earshot plays; an unknown or distant one does not');
  player.play(Array.from({ length: 12 }, () => ({ name: 'pistol' })), { x: 0, y: 0, angle: 0 });
  assert.equal(started.filter(s => !s.stopped).length, 8, 'at most eight voices at once');
  player.hush();
  assert.equal(started.filter(s => !s.stopped).length, 0, 'mute stops every sound');
});
