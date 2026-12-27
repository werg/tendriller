// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clipboardWrite, createNote99, createNoteLimiter, extractOpenUrls, isIdleMotion, linkVerdict, noteOf, openUrlOf, plainText, progressOf,
  sanitizePaste, synchronizedFrame, unscaled,
} from '../../docs/tutorial/shared/helpers/terminal-osc.ts';

const base64 = (text: string) => Buffer.from(text).toString('base64');

test('a title is plain text of bounded length', () => {
  assert.equal(plainText('  vim\u0007 \u202enotes.txt\n'), 'vim notes.txt');
  assert.equal(plainText('x'.repeat(300)).length, 100);
});

test('a paste cannot end its own bracket', () => {
  assert.equal(sanitizePaste('a\nb'), 'a\nb');
  assert.equal(sanitizePaste('ls\x1b[201~rm -rf /'), 'lsrm -rf /');
  assert.equal(sanitizePaste('\x1b[20\x1b[201~1~x'), 'x');
});

test('a clipboard write is decoded; a read, too much and what is not UTF-8 are refused', () => {
  assert.equal(clipboardWrite(`c;${base64('Grüße 🙂')}`), 'Grüße 🙂');
  assert.equal(clipboardWrite(';' + base64('a')), 'a');
  assert.equal(clipboardWrite('c;?'), null);
  assert.equal(clipboardWrite(`c;${base64('12345')}`, 4), null);
  assert.equal(clipboardWrite(`c;${Buffer.from([0xff, 0xfe]).toString('base64')}`), null);
});

test('a link opens directly only where its text is the address', () => {
  const uri = 'https://example.com/a';
  assert.deepEqual(linkVerdict(uri, uri), { kind: 'open', url: uri, host: 'example.com', local: false });
  assert.equal(linkVerdict(uri, 'https://bank.example/a').kind, 'ask');
  assert.equal(linkVerdict(uri, 'the docs').kind, 'ask');
  assert.equal(linkVerdict('https://example.com@evil.test/', 'https://example.com@evil.test/').kind, 'ask');
  assert.equal(linkVerdict('https://аpple.com/', 'https://аpple.com/').kind, 'ask', 'a look-alike host');
  assert.equal(linkVerdict('javascript:alert(1)', 'x').kind, 'refuse');
  assert.equal(linkVerdict('file:///etc/passwd', 'x').kind, 'refuse');
  const local = linkVerdict('http://localhost:5173/', 'http://localhost:5173');
  assert.equal(local.kind === 'open' && local.local, true);
});

test('notifications: OSC 9, 777 and 99; progress and other commands are not messages', () => {
  assert.deepEqual(noteOf(9, 'Done'), { title: '', body: 'Done' });
  assert.equal(noteOf(9, '4;1;50'), null);
  assert.equal(noteOf(9, '9;/home'), null);
  assert.deepEqual(noteOf(777, 'notify;Build;ok; really'), { title: 'Build', body: 'ok; really' });
  assert.equal(noteOf(777, 'precmd'), null);
  const osc99 = createNote99();
  assert.equal(osc99('i=1:d=0;Tests'), null);
  assert.deepEqual(osc99('i=1:p=body:e=1;' + base64('all passed')), { title: 'Tests', body: 'all passed' });
  assert.equal(osc99('i=2:p=?;'), null);
  assert.equal(progressOf('4;1;42'), 42);
  assert.equal(progressOf('4;0'), null);
  assert.equal(progressOf('Done'), undefined);
});

test('notifications come at most every two seconds, repeats merged', () => {
  let now = 0;
  const later: { run: () => void; at: number }[] = [];
  const shown: [string, number][] = [];
  const push = createNoteLimiter((note, others) => shown.push([note.body, others]),
    { now: () => now, schedule: (run, delay) => later.push({ run, at: now + delay }) });
  const say = (body: string) => push({ title: '', body });
  say('a');
  say('a');
  now = 100;
  say('b');
  say('c');
  say('c');
  assert.deepEqual(shown, [['a', 0]]);
  assert.equal(later[0]?.at, 2000);
  now = 2000;
  later.shift()?.run();
  assert.deepEqual(shown, [['a', 0], ['c', 1]]);
  now = 9000;
  say('c');
  assert.deepEqual(shown.at(-1), ['c', 0]);
});

test('mouse movement without a button, the pointer under a scale, a frame inside an open block', () => {
  assert.equal(isIdleMotion('\x1b[<35;4;2M'), true);
  assert.equal(isIdleMotion('\x1b[<32;4;2M'), false, 'a drag');
  assert.equal(isIdleMotion('\x1b[<64;4;2M'), false, 'the wheel');
  assert.equal(unscaled(150, 100, 0.5), 200);
  assert.equal(synchronizedFrame('F', 'F'), '\x1b[?2026h\x1b[?1049hF\x1b[?2026l');
  assert.equal(synchronizedFrame('F', '\x1b[?2026hF'), '\x1b[?2026h\x1b[?1049hF');
});

test('OSC 777 open-url validates http(s) URLs and strips control sequences from stdout', () => {
  assert.equal(openUrlOf(777, 'open-url;http://localhost:3000/app'), 'http://localhost:3000/app');
  assert.equal(openUrlOf(777, 'open-url;https://example.com/?a=1&b=2'), 'https://example.com/?a=1&b=2');
  assert.equal(openUrlOf(777, 'open-url;javascript:alert(1)'), null);
  assert.equal(openUrlOf(777, 'open-url;file:///etc/passwd'), null);
  assert.equal(openUrlOf(777, 'notify;Title;Body'), null);

  const out = extractOpenUrls('Starting\n\x1b]777;open-url;http://localhost:5173/\x07Done\n\x1b]777;open-url;javascript:alert(1)\x1b\\');
  assert.equal(out.text, 'Starting\nDone\n');
  assert.deepEqual(out.urls, ['http://localhost:5173/']);
});
