import assert from 'node:assert/strict';
import test from 'node:test';
import {
  terminalInputPolicy,
} from '../../docs/tutorial/templates/desktop/interaction-policy.mjs';
import { fake } from './helpers/fake.mjs';

const draft = { barrier: false, flushVfs: false };
const commit = { barrier: true, flushVfs: false };
const write = { barrier: true, flushVfs: true };

test('Nano stages editing, Ctrl-X, save choice and filename edits until confirmation', () => {
  for (const appName of ['nano', '/pkg/nano', 'rnano']) {
    const input = (data, prompt) => terminalInputPolicy({ appName, data, prompt });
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
    const input = data => terminalInputPolicy({ appName, data });
    for (const chunk of ['1+1', 'n', '\x1b[A', '\x7f']) assert.deepEqual(input(chunk), draft);
    for (const chunk of ['\r', '\n', '1+1\r']) assert.deepEqual(input(chunk), write);
    for (const chunk of ['\x03', '\x04', '\x11', '\x1c']) assert.deepEqual(input(chunk), commit);
  }
});

test('coalesced save keys use the same guarded interaction as individual keys',async()=>{
  const {nanoExitController}=(await import('../../docs/tutorial/templates/desktop/nano-exit.mjs'));
  const lines=[' GNU nano 9.3   notes.txt  Modified','','','','^G Help','^X Exit'];
  const term={rows:6,buffer:{active:{baseY:0,cursorY:1,getLine:i=>({translateToString:()=>lines[i]})}}};
  for (const chunks of [['\x18','y','\r'],['\x18y','\r'],['\x18','Y\r'],['\x18y\r']]) {
    const saves=[];
    const exit=nanoExitController(fake(term),()=>assert.fail('unexpected guest round trip'),fake({
      show(){},hide(){},transact:(action,name)=>saves.push([action,name]),
    }));
    for(const chunk of chunks) assert.equal(exit.input(chunk),true);
    assert.deepEqual(saves,[['save','notes.txt']]);
  }
  const exit=nanoExitController(fake(term),()=>assert.fail(),fake({show(){},hide(){},transact:()=>assert.fail()}));
  assert.equal(exit.input('paste\x18y\r'),false);
  assert.equal(exit.input('\x18y\rmore'),false);
});
