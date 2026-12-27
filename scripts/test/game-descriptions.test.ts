// Game canvases in words (docs/tutorial/templates/desktop/game-descriptions.ts): events said
// once, calmly, and a description that follows the canvas.
import assert from 'node:assert/strict';
import test from 'node:test';
import { gameEvents, mountCanvasDescription } from '../../docs/tutorial/templates/desktop/game-descriptions.ts';
import { fake } from './helpers/fake.ts';

interface FakeDescNode {
  tag: string;
  id?: string;
  textContent: string;
  removed?: boolean;
  remove(): void;
}

test('events: said once when they happen, not on every reading', () => {
  const life = (alive: number, paused: number) => ({ values: { generation: 1, alive, paused, speed: 2 } });
  assert.deepEqual(gameEvents('life', null, life(5, 0)), [], 'nothing on the first reading');
  assert.deepEqual(gameEvents('life', life(5, 0), life(5, 1)), ['Paused']);
  assert.deepEqual(gameEvents('life', life(5, 1), life(5, 1)), []);
  assert.deepEqual(gameEvents('life', life(5, 1), life(0, 0)), ['Running', 'The board is empty']);
  const doom = (health: number, ammo: number, seat = 0) => ({ seat, values: { health, armor: 0, ammo } });
  assert.deepEqual(gameEvents('freedoom', doom(60, 10), doom(20, 10)), ['Health low: 20']);
  assert.deepEqual(gameEvents('freedoom', doom(20, 10), doom(15, 10)), [], 'already low');
  assert.deepEqual(gameEvents('freedoom', doom(20, 1), doom(0, 0)), ['You are down', 'Out of ammo']);
  assert.deepEqual(gameEvents('freedoom', doom(60, 10, -1), doom(0, 0, -1)), [], 'a spectator hears no one else\'s health');
  assert.deepEqual(gameEvents('freedoom', doom(60, 10, 0), doom(10, 10, 1)), [], 'a new seat starts fresh');
});

test('the canvas points to a description that follows the game, and events are announced', () => {
  const nodes: FakeDescNode[] = [];
  const doc = {
    hidden: false,
    createElement: (tag: string): FakeDescNode => ({ tag, textContent: '', remove() { this.removed = true; } }),
  };
  const attrs: Record<string, string> = {};
  const canvas = {
    ownerDocument: doc,
    isConnected: true,
    hidden: false,
    after: (...added: Array<string | Node>) => { nodes.push(added[0] as unknown as FakeDescNode); },
    setAttribute: (k: string, v: string) => { attrs[k] = v; },
    removeAttribute: (k: string) => { delete attrs[k]; },
  };
  let state = { values: { generation: 1, alive: 3, paused: 0, speed: 2 } };
  const said: string[] = [];
  const view = mountCanvasDescription(fake<HTMLCanvasElement>(canvas), { kind: 'life', read: () => state, every: 1e6, say: text => said.push(text), doc: fake(doc) });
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
