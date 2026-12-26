import assert from 'node:assert/strict';
import test from 'node:test';
import {
  terminalInputPolicy,
} from '../../docs/tutorial/templates/desktop/interaction-policy.ts';
import { fake } from './helpers/fake.ts';

const draft = { barrier: false, flushVfs: false };
const commit = { barrier: true, flushVfs: false };
const write = { barrier: true, flushVfs: true };

test('Nano stages editing, Ctrl-X, save choice and filename edits until confirmation', () => {
  for (const appName of ['nano', '/pkg/nano', 'rnano']) {
    const input = (data: string, prompt?: string) => terminalInputPolicy({ appName, data, prompt });
    const question = 'Save modified buffer?   ';
    const filename = 'File Name to Write: notes.txt';
    for (const chunk of ['text', 'n', '\r', '\x18', '\x0f', '\x03', 'hello\rworld']) assert.deepEqual(input(chunk), draft);
    for (const chunk of ['Y', 'y', '\x03', '\x18']) assert.deepEqual(input(chunk, question), draft);
    for (const chunk of ['n', '\x03', 'new.txt\rmore']) assert.deepEqual(input(chunk, filename), draft);
    for (const key of ['\r', '\n', '\r\n']) assert.deepEqual(input(key, filename), write);
    assert.deepEqual(input('\r', 'Write to File: another.txt'), write);
    assert.deepEqual(input('N', question), commit);
    assert.deepEqual(input('n', question), commit);
    assert.deepEqual(input('n', 'Save modified buffer?\nCancelled'), draft);
    assert.deepEqual(input('n', 'old Save modified buffer?'), draft);
    assert.deepEqual(input('n', 'Save modified bu'), draft);
    assert.deepEqual(input('no', question), draft);
  }
});

test('POSIX REPL input flushes VFS on submit for all programs and commits without flush on interrupts', () => {
  for (const appName of ['bc', 'python', 'sqlite3', 'pi', 'unknown', undefined]) {
    const input = (data: string) => terminalInputPolicy({ appName, data });
    for (const chunk of ['1+1', 'n', '\x1b[A', '\x7f']) assert.deepEqual(input(chunk), draft);
    for (const chunk of ['\r', '\n', '1+1\r']) assert.deepEqual(input(chunk), write);
    for (const chunk of ['\x03', '\x04', '\x11', '\x1c']) assert.deepEqual(input(chunk), commit);
  }
});

test('coalesced save keys use the same guarded interaction as individual keys', async () => {
  const { nanoExitController } = await import('../../docs/tutorial/templates/desktop/nano-exit.ts');
  const lines = [' GNU nano 9.3   notes.txt  Modified', '', '', '', '^G Help', '^X Exit'];
  const term = { rows: 6, buffer: { active: { baseY: 0, cursorY: 1, getLine: (i: number) => ({ translateToString: () => lines[i] }) } } };
  for (const chunks of [['\x18', 'y', '\r'], ['\x18y', '\r'], ['\x18', 'Y\r'], ['\x18y\r']]) {
    const saves: [string, string][] = [];
    const exit = nanoExitController(fake(term), () => assert.fail('unexpected guest round trip'), fake({
      show() {},
      hide() {},
      transact: (action: string, name: string) => { saves.push([action, name]); return true; },
    }));
    for (const chunk of chunks) assert.equal(exit.input(chunk), true);
    assert.deepEqual(saves, [['save', 'notes.txt']]);
  }
  const exit = nanoExitController(fake(term), () => assert.fail(), fake({ show() {}, hide() {}, transact: () => assert.fail() }));
  assert.equal(exit.input('paste\x18y\r'), false);
  assert.equal(exit.input('\x18y\rmore'), false);
});

test('nanoExitController keeps the save choice open across background renders before Modified paints, and closes if Nano exits', async () => {
  const { nanoExitController } = await import('../../docs/tutorial/templates/desktop/nano-exit.ts');
  let lines = [' GNU nano 9.3   notes.txt', '', '', '', '^G Help', '^X Exit'];
  let shown = 0;
  let hidden = 0;
  const term = { rows: 6, buffer: { active: { baseY: 0, cursorY: 1, getLine: (i: number) => ({ translateToString: () => lines[i] }) } } };
  const saves: [string, string][] = [];
  const exit = nanoExitController(fake(term), () => assert.fail('unexpected guest round trip'), fake({
    show() { shown++; },
    hide() { hidden++; },
    afterFrame: (fn: () => void) => fn(),
    transact: (action: string, name: string) => { saves.push([action, name]); return true; },
  }));

  // User types and immediately presses Ctrl-X before the header shows Modified.
  assert.equal(exit.input('hello'), false);
  assert.equal(exit.input('\x18'), true);
  assert.equal(exit.active, true);
  assert.equal(shown, 1);

  // A background render arrives before Modified is painted on row 0: choice menu must remain open.
  exit.rendered();
  assert.equal(exit.active, true);
  assert.equal(hidden, 0);

  // Clicking Discard still succeeds cleanly.
  assert.equal(exit.input('n'), true);
  assert.deepEqual(saves, [['discard', 'notes.txt']]);
  assert.equal(exit.active, false);

  // Re-open choice menu after a frame clears `uncertain`, then simulate Nano exiting to shell prompt: rendered() must close it.
  exit.rendered();
  assert.equal(exit.input('world'), false);
  assert.equal(exit.input('\x18'), true);
  assert.equal(exit.active, true);
  lines = ['$ ', '', '', '', '', ''];
  exit.rendered();
  assert.equal(exit.active, false);
});
