import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import test from 'node:test';
import { catalog, puzzleGames } from '../../docs/tutorial/templates/desktop/gui-catalog.mjs';
import { matchPuzzles } from '../../docs/tutorial/templates/desktop/puzzle-picker.mjs';

const desktop = new URL('../../docs/tutorial/templates/desktop/', import.meta.url);
const desktopAssets = new URL('../../docs/tutorial/templates/desktop-assets/', import.meta.url);
const ids = games => games.map(game => game.id);

test('the Puzzles picker lists 40 games, each its own lazily loaded app', async () => {
  assert.equal(puzzleGames.length, 40);
  assert.equal(new Set(ids(puzzleGames)).size, 40);
  assert.ok(ids(puzzleGames).includes('fifteen'), 'the replay link addresses Fifteen as `fifteen`');
  assert.ok(!ids(puzzleGames).includes('puzzle-fifteen'));
  for (const game of puzzleGames) {
    assert.equal(game.runtime, 'puzzle');
    assert.ok(game.title && game.description && !/[<>&]\w*;/u.test(game.description), game.id);
    assert.equal(catalog.find(app => app.id === game.id), game, `${game.id} keeps its own checkpoints`);
    await access(new URL(`${game.id}.json`, desktop)).catch(() => access(new URL(`${game.id}.json`, desktopAssets)));
  }
  assert.match(puzzleGames.find(game => game.id === 'puzzle-unequal').description, /> signs/u);
});

test('the catalog drops the removed studios and holds one entry per app', () => {
  assert.equal(new Set(ids(catalog)).size, catalog.length);
  assert.ok(ids(catalog).includes('excalidraw'));
  assert.ok(ids(catalog).includes('nethack'));
  for (const removed of ['vector', 'art', 'cad', 'qt', 'puzzles']) assert.ok(!ids(catalog).includes(removed), removed);
});

test('picker search matches every word of a name or description, ignoring case', () => {
  assert.equal(matchPuzzles('').length, 40);
  assert.equal(matchPuzzles('   ').length, 40);
  assert.deepEqual(ids(matchPuzzles('MINES')), ['puzzle-inertia', 'puzzle-mines']);
  assert.deepEqual(ids(matchPuzzles('sudoku')), []);
  assert.deepEqual(ids(matchPuzzles('Black box')), ['puzzle-blackbox']);
  assert.deepEqual(ids(matchPuzzles('latin square')), ['puzzle-keen', 'puzzle-towers', 'puzzle-unequal']);
  assert.deepEqual(ids(matchPuzzles('closed loop')), ['puzzle-loopy', 'puzzle-pearl']);
  assert.deepEqual(matchPuzzles('no such puzzle'), []);
});

test('the drawer registers flagship launchers by id and drops removed apps', async () => {
  const html = await readFile(new URL('index.html', desktop), 'utf8');
  const drawer = html.slice(html.indexOf('<aside id="sidebar"'), html.indexOf('</aside>'));
  const headings = [...drawer.matchAll(/<h3 id="cat-[a-z]+">([^<]+)/gu)].map(match => match[1].trim());
  assert.deepEqual(headings, ['Start here', 'Games', 'Workspace apps', 'System']);
  for (const id of ['excalidraw', 'chess', 'freedoom', 'life', 'nethack']) {
    assert.match(drawer, new RegExp(`<button type="button" id="open-${id}" data-app="${id}" hidden>`, 'u'), id);
  }
  // One Game of Life: the shared simulation
  assert.equal(drawer.match(/data-icon="life"/gu)?.length, 1);
  assert.doesNotMatch(html, /life-sim/u);
  for (const id of ['local-shell', 'pi', 'puzzles', 'files', 'room-chat', 'connect-agent', 'procs', 'forks']) {
    assert.match(drawer, new RegExp(`id="open-${id}"`, 'u'), id);
  }
  for (const id of ['shared-shell', 'canvas', 'diagram', 'calc', 'chip8', 'editor', 'tui', 'tui-edit', 'kilo',
    'sqlite', 'git', 'data', 'markdown', 'fifteen', 'life-together']) {
    assert.doesNotMatch(html, new RegExp(`id="open-${id}"`, 'u'), id);
  }
  for (const asset of ['qt.json', 'art.json', 'cad.json', 'vector.json']) {
    await assert.rejects(access(new URL(asset, desktop)), asset);
  }
});
