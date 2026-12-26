// Terminal output reaches screen readers line by line (shared/helpers/terminal-announcer.ts):
// batched, without colour codes, long bursts summarised, a bounded log.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createOutputAnnouncer, createScreenAnnouncer, screenChanges } from '../../docs/tutorial/shared/helpers/terminal-announcer.ts';
import { fake } from './helpers/fake.ts';

interface FakeNode {
  tag: string;
  textContent: string;
}

function fakeLog() {
  const log = {
    children: [] as FakeNode[],
    append(...nodes: (string | Node)[]) { for (const node of nodes) this.children.push(node as unknown as FakeNode); },
    get firstElementChild() { const [first] = this.children; return first && { remove: () => this.children.shift() }; },
  };
  const doc = { createElement: (tag: string): FakeNode => ({ tag, textContent: '' }) };
  const timers: (() => void)[] = [];
  const say = createOutputAnnouncer(fake<Element>(log as unknown as Partial<Element>), fake<Document>(doc), { schedule: (fn: () => void) => timers.push(fn) });
  const tick = (): void => { while (timers.length) timers.shift()?.(); };
  return { log, say, tick, spoken: () => log.children.map(p => p.textContent) };
}

test('output written in pieces is spoken once per batch, as plain lines', () => {
  const t = fakeLog();
  t.say('$ ls\r\n');
  t.say('\x1b[1;32mnotes.md\x1b[0m  ');
  t.say('report.csv\r\n\r\n\x1b]0;title\x07');
  assert.deepEqual(t.spoken(), [], 'nothing until the batch ends');
  t.tick();
  assert.deepEqual(t.spoken(), ['$ ls\nnotes.md  report.csv']);
  // Blank output says nothing.
  t.say('\r\n  \r\n');
  t.tick();
  assert.equal(t.log.children.length, 1);
});

test('a burst of output is summarised, and the log keeps only the last 30 entries', () => {
  const t = fakeLog();
  t.say(Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n'));
  t.tick();
  const [burst] = t.spoken();
  assert.equal(burst.split('\n').length, 11);
  assert.match(burst, /^line 1\n/u);
  assert.match(burst, /line 10\n… and 30 more lines$/u);
  // Twelve lines are still read in full.
  t.say(Array.from({ length: 12 }, (_, i) => `row ${i}`).join('\n'));
  t.tick();
  assert.equal(t.spoken()[1].split('\n').length, 12);
  for (let i = 0; i < 40; i++) { t.say(`out ${i}\n`); t.tick(); }
  assert.equal(t.log.children.length, 30);
  assert.equal(t.spoken().at(-1), 'out 39');
  assert.equal(t.spoken()[0], 'out 10');
});

// A 10-row nano: title, body, message line and two help lines.
const nano = (body: string[], { message = '', title = '  GNU nano 8.2            notes.txt' } = {}): string[] => [
  title, ...body, ...Array<string>(6 - body.length).fill(''), message,
  '^G Help     ^O Write Out ^W Where Is  ^K Cut',
  '^X Exit     ^R Read File ^\\ Replace   ^U Paste',
].map(row => '\x1b[7m' + row + '\x1b[0m');

test('nano: opening speaks the title, the cursor line and the message, not the whole screen', () => {
  const screen = nano(['first line', 'second line'], { message: '[ Read 2 lines ]' });
  assert.deepEqual(screenChanges([], screen, { cursor: 1 }), ['GNU nano 8.2            notes.txt', 'first line', '[ Read 2 lines ]']);
});

test('nano: moving the cursor speaks the new line; typing on it speaks nothing more', () => {
  const a = nano(['first line', 'second line']);
  assert.deepEqual(screenChanges(a, a, { prevCursor: 1, cursor: 2 }), ['second line']);
  const typed = nano(['first line', 'second line!']);
  assert.deepEqual(screenChanges(a, typed, { prevCursor: 2, cursor: 2 }), []);
  assert.deepEqual(screenChanges(a, a, { prevCursor: 2, cursor: 2 }), [], 'nothing changed');
});

test('nano: a prompt or message speaks the message line, not the help lines that change with it', () => {
  const a = nano(['first line']);
  const prompt = nano(['first line'], { message: 'File Name to Write: notes.txt' }).map((row, i, all) =>
    i >= all.length - 2 ? '^G Help     M-D DOS Format  M-A Append  ^C Cancel' + i : row);
  assert.deepEqual(screenChanges(a, prompt, { prevCursor: 1, cursor: 7 }), ['File Name to Write: notes.txt']);
  const wrote = nano(['first line'], { message: '[ Wrote 1 line ]', title: '  GNU nano 8.2            notes.txt   Modified' });
  assert.deepEqual(screenChanges(a, wrote, { prevCursor: 1, cursor: 1 }),
    ['GNU nano 8.2            notes.txt   Modified', '[ Wrote 1 line ]']);
});

test('program output in blank rows is spoken; box drawing and blank rows are not', () => {
  const a = ['─ Pi ─────', 'you: hello', '', '', '', '', '', '', '', '> '];
  const b = ['─ Pi ─────', 'you: hello', 'pi: Hi! How can I help?', '│        │', '', '', '', '', '', '> '];
  assert.deepEqual(screenChanges(a, b, { prevCursor: 9, cursor: 9, footer: 1 }), ['pi: Hi! How can I help?']);
});

test('the screen announcer speaks the latest screen once per batch', () => {
  const log = {
    children: [] as { textContent: string }[],
    append(...nodes: (string | Node)[]) { for (const n of nodes) this.children.push(n as unknown as { textContent: string }); },
    get firstElementChild() { return { remove: () => this.children.shift() }; },
  };
  const timers: (() => void)[] = [];
  const say = createScreenAnnouncer(fake<Element>(log as unknown as Partial<Element>), fake<Document>({ createElement: () => ({ textContent: '' }) }), { schedule: (fn: () => void) => timers.push(fn) });
  say(nano(['one']), 1);
  say(nano(['one', 'two']), 2);
  assert.equal(timers.length, 1);
  timers.shift()?.();
  assert.deepEqual(log.children.map(p => p.textContent), ['GNU nano 8.2            notes.txt\ntwo']);
  say(nano(['one', 'two']), 1);
  timers.shift()?.();
  assert.deepEqual(log.children.map(p => p.textContent).at(-1), 'one');
});
