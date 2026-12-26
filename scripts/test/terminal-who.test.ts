// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import { createProgramStore, freshChars, leaveProgram, speaksFor, utf8Bytes } from '../../docs/tutorial/shared/helpers/terminal-who.ts';

const viewer = { historical: false, canWrite: true, local: false, sending: false };

test('one browser answers: the starter until someone types, then whoever typed last', () => {
  const starter = createProgramStore();
  starter.launched('vim');
  const other = createProgramStore();
  const say = (store: typeof starter, lastInput: string | null) => speaksFor({ ...viewer, lastInput, memory: store.of('vim') });

  assert.equal(say(starter, null), true);
  assert.equal(say(other, null), false, 'a second viewer does not answer');

  other.of('vim').mine.add('write-2');
  assert.equal(say(other, 'write-2'), true);
  assert.equal(say(starter, 'write-2'), false);
  assert.equal(say(starter, 'write-of-nobody-here'), false);
});

test('a past step and a viewer who cannot write never answer', () => {
  const memory = createProgramStore().of('vim');
  memory.mine.add('w');
  assert.equal(speaksFor({ ...viewer, lastInput: 'w', memory }), true);
  assert.equal(speaksFor({ ...viewer, historical: true, lastInput: 'w', memory }), false);
  assert.equal(speaksFor({ ...viewer, canWrite: false, lastInput: 'w', memory }), false);
});

test('output is new once; what was there at the first look of another browser is not', () => {
  const store = createProgramStore();
  store.launched('here');
  const text = 'héllo 🙂';
  assert.equal(freshChars(store.of('here'), text, utf8Bytes(text)), text.length);
  assert.equal(freshChars(store.of('here'), text, utf8Bytes(text)), 0, 'a replay');
  assert.equal(freshChars(store.of('here'), `${text} é🙂`, utf8Bytes(`${text} é🙂`)), ' é🙂'.length);

  const joined = store.of('elsewhere');
  assert.equal(freshChars(joined, text, utf8Bytes(text)), 0);
  assert.equal(freshChars(joined, `${text}!`, utf8Bytes(text) + 1), 1);
  // An earlier step (a rewind) has nothing new, and neither has the way back
  assert.equal(freshChars(joined, 'h', 1), 0);
  assert.equal(freshChars(joined, `${text}!`, utf8Bytes(text) + 1), 0);
});

test('what a program prints while it has no view is not new in the next one', () => {
  const store = createProgramStore();
  store.launched('p');
  const memory = store.of('p');
  leaveProgram(memory);
  assert.equal(freshChars(memory, 'ab', 2), 2, 'closed before it showed anything');
  leaveProgram(memory);
  assert.equal(freshChars(memory, 'abcd', 4), 0);
  assert.equal(freshChars(memory, 'abcde', 5), 1);
});
