// Game canvases in words (docs/tutorial/templates/desktop/game-descriptions.mjs): Life and
// Freedoom described from their own heads-up values and lobby, events said once, calmly.
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeDoom, describeLife, gameEvents, mountCanvasDescription, whoText } from '../../docs/tutorial/templates/desktop/game-descriptions.mjs';
import { fake } from './helpers/fake.mjs';

const players = [
  { slot: 0, name: 'You', here: true, colourName: 'green' },
  { slot: 1, name: 'Ada', here: false, colourName: 'indigo' },
];

test('Life: generation, live cells, speed or pause, the cell under the cursor, who plays', () => {
  assert.equal(describeLife({ values: { generation: 1204, alive: 342, paused: 0, speed: 2 }, players }),
    'Game of Life, generation 1,204, 342 live cells, running normal. Playing: you (green), Ada (indigo).');
  assert.equal(describeLife({ values: { generation: 7, alive: 1, paused: 1, speed: 2 }, cursor: { x: 0, y: 4, alive: false } }),
    'Game of Life, generation 7, 1 live cell, paused. Cell column 1, row 5, empty. No one is playing.');
  assert.equal(whoText([{ name: 'Ada', here: false, colourName: 'brown' }]), 'Playing: Ada (brown).');
});

test('Doom Clone: your health, armor and ammo; a watcher follows the first player; down at zero health', () => {
  const said = [
    describeDoom({ values: { health: 87, armor: 12, ammo: 40 }, seat: 0, players }),
    describeDoom({ values: { health: 0, armor: 0, ammo: 3 }, seat: -1 }),
  ];
  assert.deepEqual(said, [
    'Doom Clone. You: health 87, armor 12, ammo 40. Playing: you (green), Ada (indigo).',
    'Doom Clone. Watching the green player: down. No one is playing.',
  ]);
  for (const text of said) assert.doesNotMatch(text, /\bP\d+\b|\bseats?\b/iu, 'no place numbers or seats in what a screen reader hears');
});

test('events: said once when they happen, not on every reading', () => {
  const life = (alive, paused) => ({ values: { generation: 1, alive, paused, speed: 2 } });
  assert.deepEqual(gameEvents('life', null, life(5, 0)), [], 'nothing on the first reading');
  assert.deepEqual(gameEvents('life', life(5, 0), life(5, 1)), ['Paused']);
  assert.deepEqual(gameEvents('life', life(5, 1), life(5, 1)), []);
  assert.deepEqual(gameEvents('life', life(5, 1), life(0, 0)), ['Running', 'The board is empty']);
  const doom = (health, ammo, seat = 0) => ({ seat, values: { health, armor: 0, ammo } });
  assert.deepEqual(gameEvents('doom', doom(60, 10), doom(20, 10)), ['Health low: 20']);
  assert.deepEqual(gameEvents('doom', doom(20, 10), doom(15, 10)), [], 'already low');
  assert.deepEqual(gameEvents('doom', doom(20, 1), doom(0, 0)), ['You are down', 'Out of ammo']);
  assert.deepEqual(gameEvents('doom', doom(60, 10, -1), doom(0, 0, -1)), [], 'a spectator hears no one else\'s health');
  assert.deepEqual(gameEvents('doom', doom(60, 10, 0), doom(10, 10, 1)), [], 'a new seat starts fresh');
});

test('the canvas points to a description that follows the game, and events are announced', () => {
  const nodes = [];
  const doc = ({ hidden: false, createElement: tag => ({ tag, textContent: '', remove() { this.removed = true; } }) });
  const attrs = {};
  const canvas = { ownerDocument: doc, isConnected: true, hidden: false, after: node => nodes.push(node),
    setAttribute: (k, v) => { attrs[k] = v; }, removeAttribute: k => { delete attrs[k]; } };
  let state = { values: { generation: 1, alive: 3, paused: 0, speed: 2 } };
  const said = [];
  const view = mountCanvasDescription(/** @type {HTMLCanvasElement} a partial one */ (fake(canvas)), { kind: 'life', read: () => state, every: 1e6, say: text => said.push(text), doc: fake(doc) });
  assert.equal(attrs['aria-describedby'], nodes[0].id);
  assert.match(nodes[0].textContent, /^Game of Life, generation 1, 3 live cells, running normal\./u);
  state = { values: { generation: 9, alive: 0, paused: 1, speed: 2 } };
  // Hidden: nothing is read or said
  canvas.hidden = true;
  view.refresh();
  assert.match(nodes[0].textContent, /generation 1,/u);
  canvas.hidden = false;
  view.refresh();
  assert.match(nodes[0].textContent, /generation 9, 0 live cells, paused/u);
  assert.deepEqual(said, ['Paused. The board is empty.']);
  view.refresh();
  assert.equal(said.length, 1);
  view.destroy();
  assert.equal(nodes[0].removed, true);
  assert.equal(attrs['aria-describedby'], undefined);
});
