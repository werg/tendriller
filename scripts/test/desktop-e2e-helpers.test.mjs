// The Desktop browser scenarios' shared helpers (scripts/test/browser/desktop-terminal.mjs,
// desktop-windows.mjs), tested without a browser: the pattern that matches only a program's own
// output row, the dialog that always closes, and the rendered-text comparison.
import assert from 'node:assert/strict';
import test from 'node:test';
import { hasOutputLine, outputLinePattern, screenTail, waitForOutputLine } from './browser/desktop-terminal.mjs';
import { expectSameRenderedText, renderedText, withDialog } from './browser/desktop-windows.mjs';

const screen = 'shared:/home$ python3 -c \'print("waiting", flush=True); input()\'\r\nwaiting\r\n[python3-ab12] exited with status 7\r\nshared:/home$ ';

test('a wait for an output row is not met by the typed command that holds the same text', () => {
  assert.equal(hasOutputLine('shared:/home$ echo ready-0 && echo done\r\nready-0\r\ndone\r\nshared:/home$ ', 'done'), true);
  // Only the input row so far: the command says "done" and "waiting", the program has not printed either
  assert.equal(hasOutputLine('shared:/home$ echo ready-0 && echo done', 'done'), false, 'the typed line ends in the wanted word');
  assert.equal(hasOutputLine(screen.split('\r\n')[0], 'waiting'), false, 'the command prints "waiting" but is not the printed row');
  assert.equal(hasOutputLine(screen, 'waiting'), true, 'the program printed it on a row of its own');
});

test('a row matches whole: from the start, to the end, with a carriage return or trailing space, never a part', () => {
  for (const text of ['ready-0', 'ready-0\n', 'a\nready-0', 'a\r\nready-0\r\nb', 'a\nready-0  \nb', 'a\nready-0\t\r\nb']) assert.equal(hasOutputLine(text, 'ready-0'), true, JSON.stringify(text));
  for (const text of ['ready-01', '0ready-0', 'a ready-0', 'ready-0 b', '$ ready-0', 'a\nready-0b\n', '']) assert.equal(hasOutputLine(text, 'ready-0'), false, JSON.stringify(text));
  assert.equal(hasOutputLine('a\nx.y (1)\nb', 'x.y (1)'), true, 'a string is the row, its regexp characters literal');
  assert.equal(hasOutputLine('a\nxzy (1)\nb', 'x.y (1)'), false);
});

test('a RegExp must match the whole row; its flags other than i, s and u are dropped', () => {
  assert.equal(hasOutputLine('a\n[python3-ab12] exited with status 7\nb', /\[python3-\w+\] exited with status 7/u), true);
  assert.equal(hasOutputLine('a\n[python3-ab12] exited with status 70\nb', /\[python3-\w+\] exited with status 7/u), false, 'a longer row is another row');
  assert.equal(hasOutputLine('a\nWARNING: x\nb', /warning: \w/iu), true, 'case-insensitive, whole row');
  assert.equal(hasOutputLine('a\nb\nready-0\nc', /a|ready-0/), true, 'an alternation is anchored as a whole, not per branch');
  assert.equal(hasOutputLine('xa\nb', /a|ready-0/), false);
  const pattern = outputLinePattern(/done/gm);
  assert.equal(pattern.global, false);
  assert.equal(pattern.multiline, false, 'the anchors are the text\'s, not each row\'s');
  assert.equal(pattern.test('done'), true);
  assert.equal(pattern.test('done'), true, 'no state kept between tests (no g flag)');
  assert.throws(() => outputLinePattern(''), /non-empty string or a RegExp/u);
  assert.throws(() => outputLinePattern(undefined), /non-empty string or a RegExp/u);
});

test('the screen\'s last rows go into a failure, and a wait that times out says what the screen held', async () => {
  assert.equal(screenTail('a\r\nb\r\nc\r\nd', 2), 'c\nd');
  const calls = [];
  const fake = text => {
    const locator = {
      filter: options => { calls.push(options.hasText); return locator; },
      first: () => locator,
      waitFor: async options => { calls.push(options); throw new Error('Timeout exceeded'); },
      textContent: async () => { if (text === null) throw new Error('gone'); return text; },
    };
    return locator;
  };
  await assert.rejects(waitForOutputLine(fake('one\r\ntwo\r\nshared:/home$ echo done'), 'done', { timeout: 50 }), (/** @type {import('./helpers/present.mjs').Thrown} */ error) => {
    assert.match(error.message, /No output row done within 50 ms; the screen's last rows:\none\ntwo\nshared:\/home\$ echo done\nTimeout exceeded/u);
    assert.equal(/** @type {Error} */ (error.cause).message, 'Timeout exceeded');
    return true;
  });
  assert.equal(hasOutputLine('x\ndone\ny', 'done'), true);
  assert.equal(calls[0].test('x\ndone\ny'), true, 'the locator is filtered by the output-row pattern');
  assert.equal(calls[0].test('x\n$ echo done\ny'), false);
  assert.deepEqual(calls[1], { state: 'attached', timeout: 50 });
  await assert.rejects(waitForOutputLine(fake(null), 'done', { timeout: 10 }), /the screen is not there/u);
});

test('a dialog is closed after its read, however the read ends, and a failing close never hides the read\'s failure', async () => {
  const events = [];
  const dialog = { name: 'who-can' };
  const open = async () => { events.push('open'); return dialog; };
  const close = async d => { events.push('close ' + d.name); };

  assert.equal(await withDialog(open, async d => { events.push('read ' + d.name); return 42; }, close), 42);
  assert.deepEqual(events, ['open', 'read who-can', 'close who-can']);

  events.length = 0;
  await assert.rejects(withDialog(open, async () => { throw new Error('the right is not listed'); }, close), /the right is not listed/u);
  assert.deepEqual(events, ['open', 'close who-can'], 'a read that throws still closes the dialog');

  events.length = 0;
  await assert.rejects(withDialog(open, async () => { throw new Error('read failed'); }, async () => { throw new Error('close failed'); }), /read failed/u, 'the read\'s failure is the one reported');
  await assert.rejects(withDialog(open, async () => 1, async () => { throw new Error('close failed'); }), /close failed/u, 'a close that fails after a good read is reported');

  events.length = 0;
  await assert.rejects(withDialog(async () => { throw new Error('never opened'); }, async () => events.push('read'), close), /never opened/u);
  assert.deepEqual(events, [], 'a dialog that did not open is neither read nor closed');

  // Each try of a poll opens its own and leaves none: the second try never reads the first's
  const open1 = [];
  for (const attempt of [1, 2, 3]) {
    await withDialog(async () => { open1.push(attempt); return { attempt }; }, async d => { assert.equal(open1.length, 1, 'one dialog open at a time'); return d.attempt; }, async () => { open1.pop(); });
  }
  assert.deepEqual(open1, []);

  // The default close presses the panel's Close button, or Escape when it has none, and leaves a dialog that is not open alone
  const presses = [];
  const dialogOf = ({ open = 1, button = 1 } = {}) => ({
    count: async () => open,
    page: () => ({ keyboard: { press: async key => presses.push(key) } }),
    locator: (selector, options) => ({ count: async () => button, click: async () => presses.push([selector, options.hasText]) }),
  });
  await withDialog(async () => dialogOf(), async () => {});
  await withDialog(async () => dialogOf({ button: 0 }), async () => {});
  await withDialog(async () => dialogOf({ open: 0 }), async () => { throw new Error('never filled'); }).catch(() => {});
  assert.deepEqual(presses, [['.os-panel-foot .os-btn', 'Close'], 'Escape'], 'Close, else Escape, and nothing for a dialog that is not there');
});

test('text is compared as rendered on both sides: layout line breaks are not text', async () => {
  const at = text => ({ innerText: async () => text });
  assert.equal(await renderedText(at('+0.3 for White · depth 18\n  Best line:\te2e4  ')), '+0.3 for White · depth 18 Best line: e2e4');
  // Ada's analysis breaks lines where Bob's board lays them out differently: the text is the same
  await expectSameRenderedText(at('+0.3 for White · depth 18\nBest line: e2e4'), at('+0.3 for White · depth 18 Best line: e2e4'), { timeout: 500 });
  let reads = 0;
  await expectSameRenderedText(at('depth 18'), { innerText: async () => (++reads < 3 ? 'depth 17' : 'depth 18') }, { timeout: 5_000 });
  assert.ok(reads >= 3, 'the target is read again until it renders the same text');
  await assert.rejects(expectSameRenderedText(at('depth 18'), at('depth 17'), { timeout: 300 }), /depth 18[\s\S]*depth 17|Expected|Received/u, 'another text still fails');
});
