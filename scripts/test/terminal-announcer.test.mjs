// Terminal output reaches screen readers line by line (shared/helpers/terminal-announcer.mjs):
// batched, without colour codes, long bursts summarised, a bounded log.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createOutputAnnouncer } from '../../docs/tutorial/shared/helpers/terminal-announcer.mjs';

function fakeLog() {
  const log = { children: [],
    append(node) { this.children.push(node); },
    get firstElementChild() { const [first] = this.children; return first && { remove: () => this.children.shift() }; } };
  const doc = { createElement: tag => ({ tag, textContent: '' }) };
  const timers = [];
  const say = createOutputAnnouncer(log, doc, { schedule: fn => timers.push(fn) });
  const tick = () => { while (timers.length) timers.shift()(); };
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
