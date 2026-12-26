// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import { createKittyFlags, kittyKey, type KeyPress } from '../../docs/tutorial/shared/helpers/terminal-kitty.ts';

const key = (name: string, more: Partial<KeyPress> = {}): KeyPress => ({ type: 'keydown', key: name, ...more });

test('disambiguated keys, only where the program asked', () => {
  const shiftEnter = key('Enter', { shiftKey: true });
  assert.equal(kittyKey(shiftEnter, 0), null, 'Shift+Enter stays CR');
  assert.equal(kittyKey(shiftEnter, 1), '\x1b[13;2u');
  assert.equal(kittyKey(key('Enter'), 1), null);
  assert.equal(kittyKey(key('Escape'), 1), '\x1b[27u');
  assert.equal(kittyKey(key('Tab', { shiftKey: true }), 1), '\x1b[9;2u');
  assert.equal(kittyKey(key('c', { ctrlKey: true }), 1), '\x1b[99;5u');
  assert.equal(kittyKey(key('A', { altKey: true, shiftKey: true }), 1), '\x1b[97;4u');
  assert.equal(kittyKey(key('A', { shiftKey: true }), 1), null);
  assert.equal(kittyKey(key('ArrowUp', { ctrlKey: true }), 1), null);
});

test('composed characters and the browser’s own keys are left alone', () => {
  assert.equal(kittyKey(key('Enter', { shiftKey: true, isComposing: true }), 1), null);
  assert.equal(kittyKey(key('v', { metaKey: true }), 1), null);
  assert.equal(kittyKey(key('@', { ctrlKey: true, altKey: true, getModifierState: name => name === 'AltGraph' }), 1), null);
  assert.equal(kittyKey(key('å', { altKey: true }), 1, { mac: true }), null);
});

test('event types are reported only when asked for', () => {
  const release = key('Escape', { type: 'keyup' });
  assert.equal(kittyKey(release, 1), null);
  assert.equal(kittyKey(release, 3), '\x1b[27;1:3u');
  assert.equal(kittyKey(key('c', { ctrlKey: true, repeat: true }), 3), '\x1b[99;5:2u');
  assert.equal(kittyKey(key('Enter', { type: 'keyup' }), 3), null);
});

test('each screen keeps its own stack of flags', () => {
  const kitty = createKittyFlags();
  kitty.push('normal', 1);
  kitty.push('alternate', 31);
  assert.equal(kitty.flags('alternate'), 3, 'only what is supported');
  kitty.set('alternate', 2, 3);
  assert.equal(kitty.flags('alternate'), 1);
  kitty.pop('alternate');
  assert.equal(kitty.flags('alternate'), 0);
  assert.equal(kitty.flags('normal'), 1);
  kitty.pop('normal', 9);
  assert.equal(kitty.flags('normal'), 0);
});
