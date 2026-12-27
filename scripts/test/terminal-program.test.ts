// SPDX-License-Identifier: MIT
// The program protocols on a real xterm.js parser (headless).
import assert from 'node:assert/strict';
import test from 'node:test';
import headless from '@xterm/headless';
import unicode11 from '@xterm/addon-unicode11';
import { attachProgramProtocols } from '../../docs/tutorial/shared/helpers/terminal-program.ts';

function setup({ speaks = true } = {}) {
  const term = new headless.Terminal({ cols: 80, rows: 10, scrollback: 100, allowProposedApi: true });
  const seen = { sent: [] as string[], typed: [] as string[], notes: [] as string[], titles: [] as (string | null)[], bells: 0, clips: [] as string[], progress: [] as (number | null)[], urls: [] as string[] };
  const state = { speaks };
  const protocols = attachProgramProtocols(term, {
    speaks: () => state.speaks,
    send: data => seen.sent.push(data),
    title: title => seen.titles.push(title),
    progress: percent => seen.progress.push(percent),
    notify: note => seen.notes.push(note.body),
    bell: () => { seen.bells += 1; },
    clipboard: text => seen.clips.push(text),
    openUrl: url => seen.urls.push(url),
  });
  term.onData(data => { if (protocols.typed(data)) seen.typed.push(data); });
  const write = (data: string, how: { fresh?: number; past?: boolean } = { fresh: data.length }) =>
    new Promise<void>(done => protocols.write(data, { ...how, done }));
  return { term, protocols, seen, state, write };
}

// DA1, DSR, DECRQM of synchronized output, DECRQSS, kitty's question
const QUERIES = '\x1b[c\x1b[6n\x1b[?2026$p\x1bP$qm\x1b\\\x1b[?u';
const EFFECTS = '\x1b]9;hello\x07\x07\x1b]52;c;aGk=\x07\x1b]52;c;?\x07';

test('new output is answered and acts, once', async () => {
  const { seen, write } = setup();
  await write(QUERIES + EFFECTS);
  assert.equal(seen.sent.length, 5);
  assert.ok(seen.sent.includes('\x1b[?1;2c'));
  assert.ok(seen.sent.includes('\x1b[1;1R'));
  assert.ok(seen.sent.includes('\x1b[?2026;2$y'));
  assert.ok(seen.sent.includes('\x1b[?0u'));
  assert.deepEqual(seen.notes, ['hello']);
  assert.equal(seen.bells, 1);
  assert.deepEqual(seen.clips, ['hi'], 'the read is not answered');
  assert.deepEqual(seen.typed, [], 'answers are not typing');
});

test('a replay answers nothing and acts on nothing, its new end does', async () => {
  const { seen, write } = setup();
  const old = QUERIES + EFFECTS;
  await write('\x1bc' + old + '\x1b]9;new\x07', { fresh: '\x1b]9;new\x07'.length });
  assert.deepEqual(seen.sent, []);
  assert.deepEqual(seen.notes, ['new']);
  assert.equal(seen.bells, 0);
  assert.deepEqual(seen.clips, []);
});

test('a second viewer sees notifications but neither answers nor gets the clipboard', async () => {
  const { seen, write } = setup({ speaks: false });
  await write(QUERIES + EFFECTS + '\x1b[?1004h');
  assert.deepEqual(seen.sent, []);
  assert.deepEqual(seen.clips, []);
  assert.deepEqual(seen.notes, ['hello']);
  assert.deepEqual(seen.typed, []);
});

test('a past step changes no title or progress; a replay restores them', async () => {
  const { seen, write } = setup();
  await write('\x1b]2;then\x07\x1b]9;4;1;10\x07', { past: true });
  assert.deepEqual([seen.titles, seen.progress], [[], []]);
  await write('\x1b]2;now\x1b\\\x1b]9;4;1;90\x07', {});
  assert.deepEqual([seen.titles, seen.progress], [['now'], [90]]);
});

test('what is typed goes through; focus reports only from the answering browser', async () => {
  const { term, seen, state, write } = setup();
  await write('\x1b[?1004h');
  seen.sent.length = 0;
  term.input('\x1b[I', true);
  term.input('a', true);
  state.speaks = false;
  term.input('\x1b[O', true);
  term.input('b', true);
  assert.deepEqual(seen.sent, ['\x1b[I']);
  assert.deepEqual(seen.typed, ['a', 'b']);
});

test('the keyboard flags belong to the screen and are cleared by a reset', async () => {
  const { protocols, write } = setup();
  await write('\x1b[>1u');
  assert.equal(protocols.kittyFlags(), 1);
  await write('\x1b[?1049h');
  assert.equal(protocols.kittyFlags(), 0);
  await write('\x1b[?1049l');
  assert.equal(protocols.kittyFlags(), 1);
  await write('\x1bc');
  assert.equal(protocols.kittyFlags(), 0);
});

test('a synchronized block cut across two writes stays one block; widths are Unicode 11', async () => {
  const { term, write } = setup();
  await write('\x1b[?2026hhalf');
  assert.equal(term.modes.synchronizedOutputMode, true);
  await write('\x1b[?2026l');
  assert.equal(term.modes.synchronizedOutputMode, false);
  term.loadAddon(new unicode11.Unicode11Addon());
  term.unicode.activeVersion = '11';
  await write('\r\x1b[K🚀|');
  assert.equal(term.buffer.active.cursorX, 3);
});

test('OSC 777 open-url fires only for live output when this browser speaks, and rejects unsafe schemes', async () => {
  const live = setup({ speaks: true });
  await live.write('\x1b]777;open-url;http://localhost:3000/\x07\x1b]777;open-url;javascript:alert(1)\x07');
  assert.deepEqual(live.seen.urls, ['http://localhost:3000/']);
  assert.deepEqual(live.seen.notes, []);

  // Replayed output never re-launches the browser.
  await live.write('\x1b]777;open-url;https://example.com/\x07', { fresh: 0 });
  assert.deepEqual(live.seen.urls, ['http://localhost:3000/']);

  // Non-speaking viewers do not auto-launch URLs.
  const viewer = setup({ speaks: false });
  await viewer.write('\x1b]777;open-url;https://example.com/\x07');
  assert.deepEqual(viewer.seen.urls, []);
});
