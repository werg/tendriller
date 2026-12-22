import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import test from 'node:test';
import { catalog, puzzleGames } from '../../docs/tutorial/templates/desktop/gui-catalog.mjs';
import { matchPuzzles } from '../../docs/tutorial/templates/desktop/puzzle-picker.mjs';

const desktop = new URL('../../docs/tutorial/templates/desktop/', import.meta.url);
const desktopAssets = new URL('../../docs/tutorial/templates/desktop-assets/', import.meta.url);
const ids = games => games.map(game => game.id);

test('every puzzle is its own app with its bundle shipped', async () => {
  assert.equal(new Set(ids(puzzleGames)).size, puzzleGames.length);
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

test('the catalog holds one entry per app', () => {
  assert.equal(new Set(ids(catalog)).size, catalog.length);
});

test('picker search matches every word of a name or description, ignoring case', () => {
  assert.equal(matchPuzzles('').length, puzzleGames.length);
  assert.equal(matchPuzzles('   ').length, puzzleGames.length);
  assert.deepEqual(ids(matchPuzzles('MINES')), ['puzzle-inertia', 'puzzle-mines']);
  assert.deepEqual(ids(matchPuzzles('sudoku')), []);
  assert.deepEqual(ids(matchPuzzles('Black box')), ['puzzle-blackbox']);
  assert.deepEqual(ids(matchPuzzles('latin square')), ['puzzle-keen', 'puzzle-towers', 'puzzle-unequal']);
  assert.deepEqual(ids(matchPuzzles('closed loop')), ['puzzle-loopy', 'puzzle-pearl']);
  assert.deepEqual(matchPuzzles('no such puzzle'), []);
});
