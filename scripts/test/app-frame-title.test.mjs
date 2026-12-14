// The accessible name of an app's frame (docs/tutorial/templates/desktop/app-frame.mjs frameTitle):
// the app's name, with the document's own title (sent by the bridge) when it says more.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { frameTitle } from '../../docs/tutorial/templates/desktop/app-frame.mjs';

test('the frame is named after the app, then the document title when it adds something', () => {
  assert.equal(frameTitle('Puzzles', 'Net'), 'Puzzles: Net');
  assert.equal(frameTitle('Notebook', ' analysis.ipynb  - Notebook '), 'analysis.ipynb - Notebook', 'already names the app');
  assert.equal(frameTitle('Chess', 'chess'), 'Chess', 'the same name once');
  assert.equal(frameTitle('Chess', '   '), 'Chess', 'an empty title keeps the app name');
  assert.equal(frameTitle('Chess', undefined), 'Chess');
  assert.equal(frameTitle('Draw', 'x'.repeat(300)).length, 'Draw: '.length + 100, 'a long title is cut');
});

test('the frame passes the app name in and takes its accessible name from a label message', () => {
  const source = readFileSync(new URL('../../docs/tutorial/templates/desktop/app-frame.mjs', import.meta.url), 'utf8');
  assert.match(source, /theme: theme\(\), title: app\.title \}\)/);
  assert.match(source, /data\.type === 'label'\) frame\.setAttribute\('aria-label', frameTitle\(app\.title, data\.title\)\)/);
  assert.doesNotMatch(source, /frame\.title = frameTitle/, 'the title attribute stays the app name that frames are found by');
});
